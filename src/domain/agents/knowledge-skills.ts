import { isoRandomUUID as randomUUID } from './iso-crypto';
import { z } from 'zod';
import {
  ActorIdSchema,
  ExecutionModeSchema,
  INTERNAL_SELF_USE_NOTICE,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
  type ExecutionMode,
} from '@contracts/identity';
import {
  KnowledgeCandidateSchema,
  KnowledgeCandidateStatusSchema,
  type KnowledgeCandidate,
} from '@contracts/extended-w3';
import { computeCanonicalSha256 } from './templates-collab';

// ---------------------------------------------------------------------------
// Error Model
// ---------------------------------------------------------------------------

export type KnowledgeSkillsErrorCode =
  | 'CANDIDATE_NOT_FOUND'
  | 'SOURCE_MUTATION_FORBIDDEN'
  | 'AUTO_ENABLE_FORBIDDEN'
  | 'HUMAN_APPROVAL_REQUIRED'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATUS_TRANSITION'
  | 'SKILL_NOT_FOUND'
  | 'DUPLICATE_SKILL_ID'
  | 'CAPABILITY_GAP_BLOCKED'
  | 'VALIDATION_ERROR'
  | 'TENANT_PROJECT_FORBIDDEN';

export class KnowledgeSkillsError extends Error {
  readonly code: KnowledgeSkillsErrorCode;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;
  readonly details?: Record<string, unknown>;

  constructor(
    code: KnowledgeSkillsErrorCode,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'KnowledgeSkillsError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// Audit Model
// ---------------------------------------------------------------------------

export interface KnowledgeSkillsAuditEntry {
  auditId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  action:
    | 'knowledge_candidate_staged'
    | 'experience_rule_distilled'
    | 'knowledge_candidate_reviewed'
    | 'knowledge_candidate_manually_enabled'
    | 'monitored_diff_computed'
    | 'skill_registered'
    | 'skills_compared'
    | 'skill_selected'
    | 'capability_gap_checked'
    | 'skill_tool_switched'
    | 'skill_tool_switch_blocked';
  executionMode: ExecutionMode;
  internalSelfUseNotice: string | null;
  summary: string;
  recordedAt: string;
}

// ---------------------------------------------------------------------------
// US-119 & US-145: Knowledge Candidate Staging Zone & Experience-to-Rule Distillation
// ---------------------------------------------------------------------------

export interface DistilledRulePayload {
  ruleTitle: string;
  triggerCondition: string;
  recommendedSteps: string[];
  guardrails: string[];
  occurrenceCount: number;
  evidenceRefs: string[];
  ruleSha256: string;
}

export interface KnowledgeCandidateAggregate {
  candidate: KnowledgeCandidate;
  version: number;
  topicKey: string;
  proposedAnswer: string;
  previousAnswerSummary: string | null;
  sourceDocumentRef: string;
  sourceDocumentSha256Before: string;
  sourceDocumentSha256After: string;
  /** Strictly false at creation and after review; flips true ONLY via explicit manual enable step. */
  skillEnabled: boolean;
  distilledFromExperienceIds: string[];
  distilledRule: DistilledRulePayload | null;
  reviewNote: string | null;
  manuallyEnabledByActorId: string | null;
  manuallyEnabledAt: string | null;
  executionMode: ExecutionMode;
  internalSelfUseNotice: string | null;
  auditTrail: KnowledgeSkillsAuditEntry[];
}

export interface StageKnowledgeCandidateInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  kind: KnowledgeCandidate['kind'];
  topicKey: string;
  title: string;
  sourceRef: string;
  proposedAnswer: string;
  previousAnswerSummary?: string | null;
  /** Optional read-only snapshot of source document to prove zero mutation. */
  sourceDocumentSnapshot?: Readonly<Record<string, unknown>> | string;
  /** Strictly forbidden flags; setting true throws 403. */
  mutateSourceDocument?: boolean;
  autoEnableSkill?: boolean;
  executionMode?: ExecutionMode;
  now?: string;
}

export interface RepeatedExperienceInput {
  experienceId: string;
  sourceRef: string;
  observation: string;
  occurredAt: string;
}

export interface DistillExperienceToRuleInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  topicKey: string;
  ruleTitle: string;
  triggerCondition: string;
  recommendedSteps: string[];
  guardrails?: string[];
  repeatedExperiences: RepeatedExperienceInput[];
  kind?: 'workflow_pattern' | 'skill_draft';
  /** Strictly forbidden flags; setting true throws 403. */
  mutateSourceDocuments?: boolean;
  autoEnableSkill?: boolean;
  executionMode?: ExecutionMode;
  now?: string;
}

export interface ReviewKnowledgeCandidateInput {
  tenantId: string;
  projectId: string;
  reviewerActorId: string;
  candidateId: string;
  expectedVersion: number;
  decision: 'approve_for_manual_enable' | 'reject' | 'archive';
  humanApprovalConfirmed: boolean;
  reviewNote?: string;
  /** Strictly forbidden: review approval NEVER auto-enables a Skill. */
  autoEnableImmediately?: boolean;
  executionMode?: ExecutionMode;
  now?: string;
}

export interface ManualEnableCandidateInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  candidateId: string;
  expectedVersion: number;
  explicitHumanEnableConfirmed: boolean;
  executionMode?: ExecutionMode;
  now?: string;
}

// ---------------------------------------------------------------------------
// US-120: Diff-Only Change Viewer
// ---------------------------------------------------------------------------

export const MonitoredSectionSchema = z.object({
  sectionKey: z.string().min(1).max(128),
  heading: z.string().min(1).max(240),
  content: z.string().max(16000),
});

export type MonitoredSection = z.infer<typeof MonitoredSectionSchema>;

export interface MonitoredSectionChange {
  sectionKey: string;
  heading: string;
  changeKind: 'added' | 'removed' | 'modified';
  beforeExcerpt: string | null;
  afterExcerpt: string | null;
  addedLines: string[];
  removedLines: string[];
}

export interface MonitoredChangeDiff {
  diffId: string;
  tenantId: string;
  projectId: string;
  monitorId: string;
  sourceRef: string;
  beforeVersionLabel: string;
  afterVersionLabel: string;
  beforeSha256: string;
  afterSha256: string;
  totalMonitoredSections: number;
  unchangedSectionCount: number;
  changedOnlyCount: number;
  hasMeaningfulChanges: boolean;
  noisyUnchangedFilteredOut: true;
  changes: MonitoredSectionChange[];
  summaryText: string;
  computedByActorId: string;
  computedAt: string;
}

export interface ComputeMonitoredDiffInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  monitorId: string;
  sourceRef: string;
  beforeVersionLabel: string;
  afterVersionLabel: string;
  beforeSections: MonitoredSection[];
  afterSections: MonitoredSection[];
  ignoreWhitespaceOnly?: boolean;
  now?: string;
}

// ---------------------------------------------------------------------------
// US-121 & US-135: Governed Skills, Multi-Skill Comparison & Cross-Tool Gap Detection
// ---------------------------------------------------------------------------

export const SkillLifecycleStatusSchema = z.enum([
  'draft',
  'active',
  'deprecated',
]);

export const SkillDefinitionSchema = z.object({
  skillId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  name: z.string().min(1).max(160),
  summary: z.string().min(1).max(800),
  version: z.number().int().positive(),
  lifecycleStatus: SkillLifecycleStatusSchema,
  requiredTools: z.array(z.string().min(1).max(128)),
  requiredPermissions: z.array(z.string().min(1).max(128)),
  requiredCapabilities: z.array(z.string().min(1).max(128)),
  supportedTaskTags: z.array(z.string().min(1).max(64)).min(1),
  supportedExecutionModes: z.array(ExecutionModeSchema).min(1),
  activeToolId: z.string().min(2).max(128),
  verifiedPassRate: z.number().min(0).max(1),
  reuseCount: z.number().int().nonnegative(),
  lastVerifiedAt: IsoTimestampSchema.nullable(),
  autoEnableAllowed: z.literal(false),
  createdByActorId: ActorIdSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

export interface SkillDefinitionRecord
  extends z.infer<typeof SkillDefinitionSchema> {
  auditTrail: KnowledgeSkillsAuditEntry[];
}

export const ToolRuntimeProfileSchema = z.object({
  toolId: z.string().min(2).max(128),
  displayName: z.string().min(1).max(160),
  executionMode: ExecutionModeSchema,
  availableTools: z.array(z.string().min(1).max(128)),
  grantedPermissions: z.array(z.string().min(1).max(128)),
  supportedCapabilities: z.array(z.string().min(1).max(128)),
});

export type ToolRuntimeProfile = z.infer<typeof ToolRuntimeProfileSchema>;

export interface SkillComparisonEntry {
  skillId: string;
  name: string;
  lifecycleStatus: SkillDefinitionRecord['lifecycleStatus'];
  activeToolId: string;
  taskCoverageScore: number;
  capabilityReadyScore: number;
  reliabilityScore: number;
  reuseMaturityScore: number;
  overallScore: number;
  missingTools: string[];
  missingPermissions: string[];
  missingCapabilities: string[];
  recommendation:
    | 'recommended_reuse'
    | 'reusable_with_gaps'
    | 'not_recommended';
  pros: string[];
  cons: string[];
}

export interface MultiSkillComparisonReport {
  comparisonId: string;
  tenantId: string;
  projectId: string;
  needSummary: string;
  requiredTaskTags: string[];
  recommendedSkillId: string | null;
  selectionRequiresHumanConfirm: true;
  entries: SkillComparisonEntry[];
  comparisonSummary: string;
  createdByActorId: string;
  createdAt: string;
}

export interface SkillSelectionRecord {
  selectionId: string;
  comparisonId: string;
  tenantId: string;
  projectId: string;
  selectedSkillId: string;
  selectedSkillName: string;
  selectedByActorId: string;
  rationale: string;
  explicitHumanConfirmed: true;
  selectedAt: string;
}

export interface CapabilityGapItem {
  kind: 'tool' | 'permission' | 'capability' | 'execution_mode';
  key: string;
  severity: 'blocking' | 'warning';
  message: string;
}

export interface CrossToolCapabilityGapReport {
  gapReportId: string;
  tenantId: string;
  projectId: string;
  skillId: string;
  skillName: string;
  sourceToolId: string;
  sourceToolName: string;
  targetToolId: string;
  targetToolName: string;
  switchReady: boolean;
  blockingSwitch: boolean;
  executionModeCompatible: boolean;
  missingTools: CapabilityGapItem[];
  missingPermissions: CapabilityGapItem[];
  missingCapabilities: CapabilityGapItem[];
  remediationChecklist: string[];
  summaryText: string;
  checkedByActorId: string;
  checkedAt: string;
}

export interface SkillToolSwitchResult {
  switched: true;
  skill: SkillDefinitionRecord;
  gapReport: CrossToolCapabilityGapReport;
}

// ---------------------------------------------------------------------------
// Diff Normalization Helpers
// ---------------------------------------------------------------------------

function normalizeLineForCompare(
  line: string,
  ignoreWhitespaceOnly: boolean,
): string {
  if (!ignoreWhitespaceOnly) {
    return line;
  }
  return line.trim().replace(/\s+/g, ' ');
}

function splitMeaningfulLines(
  text: string,
  ignoreWhitespaceOnly: boolean,
): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => (ignoreWhitespaceOnly ? line.trim() : line))
    .filter((line) => (ignoreWhitespaceOnly ? line.length > 0 : true));
}

function computeLineDelta(
  beforeText: string,
  afterText: string,
  ignoreWhitespaceOnly: boolean,
): { addedLines: string[]; removedLines: string[] } {
  const beforeLines = splitMeaningfulLines(beforeText, ignoreWhitespaceOnly);
  const afterLines = splitMeaningfulLines(afterText, ignoreWhitespaceOnly);

  const beforeNormSet = new Set(
    beforeLines.map((l) => normalizeLineForCompare(l, ignoreWhitespaceOnly)),
  );
  const afterNormSet = new Set(
    afterLines.map((l) => normalizeLineForCompare(l, ignoreWhitespaceOnly)),
  );

  const addedLines = afterLines.filter(
    (l) => !beforeNormSet.has(normalizeLineForCompare(l, ignoreWhitespaceOnly)),
  );
  const removedLines = beforeLines.filter(
    (l) => !afterNormSet.has(normalizeLineForCompare(l, ignoreWhitespaceOnly)),
  );

  return { addedLines, removedLines };
}

// ---------------------------------------------------------------------------
// Service Implementation
// ---------------------------------------------------------------------------

export class KnowledgeSkillsService {
  private readonly candidates = new Map<string, KnowledgeCandidateAggregate>();
  private readonly monitoredDiffs = new Map<string, MonitoredChangeDiff>();
  private readonly skills = new Map<string, SkillDefinitionRecord>();
  private readonly toolProfiles = new Map<string, ToolRuntimeProfile>();
  private readonly comparisons = new Map<string, MultiSkillComparisonReport>();
  private readonly selections = new Map<string, SkillSelectionRecord>();
  private readonly gapReports = new Map<string, CrossToolCapabilityGapReport>();

  private makeAudit(params: {
    tenantId: string;
    projectId: string;
    actorId: string;
    action: KnowledgeSkillsAuditEntry['action'];
    executionMode: ExecutionMode;
    summary: string;
    now: string;
  }): KnowledgeSkillsAuditEntry {
    return {
      auditId: `aud_ks_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      tenantId: params.tenantId,
      projectId: params.projectId,
      actorId: params.actorId,
      action: params.action,
      executionMode: params.executionMode,
      internalSelfUseNotice:
        params.executionMode === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
      summary: params.summary,
      recordedAt: params.now,
    };
  }

  // -------------------------------------------------------------------------
  // US-119: Knowledge Candidate Staging Zone
  // -------------------------------------------------------------------------

  stageKnowledgeCandidate(
    input: StageKnowledgeCandidateInput,
  ): KnowledgeCandidateAggregate {
    if (input.mutateSourceDocument === true) {
      throw new KnowledgeSkillsError(
        'SOURCE_MUTATION_FORBIDDEN',
        '知识候选区仅做隔离暂存，严禁直接改写原始知识文档或证据源。',
        403,
      );
    }
    if (input.autoEnableSkill === true) {
      throw new KnowledgeSkillsError(
        'AUTO_ENABLE_FORBIDDEN',
        '知识候选与技能草稿严禁未经人工审核自动启用。',
        403,
      );
    }

    const topicKey = input.topicKey.trim();
    const title = input.title.trim();
    const sourceRef = input.sourceRef.trim();
    const proposedAnswer = input.proposedAnswer.trim();

    if (!topicKey || !title || !sourceRef || !proposedAnswer) {
      throw new KnowledgeSkillsError(
        'VALIDATION_ERROR',
        '问题主题、候选标题、来源引用与新答案内容均不能为空。',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const executionMode: ExecutionMode =
      input.executionMode ?? 'byos_internal_self_use';
    const candidateId = `cand_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

    const sourceDocSnapshot = input.sourceDocumentSnapshot ?? {
      sourceRef,
      readOnlyBaseline: true,
    };
    const sourceDocumentSha256Before = computeCanonicalSha256(sourceDocSnapshot);

    const contentSha256 = computeCanonicalSha256({
      topicKey,
      title,
      sourceRef,
      proposedAnswer,
      kind: input.kind,
    });

    const candidate = KnowledgeCandidateSchema.parse({
      candidateId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      zone: 'candidate_only',
      sourceWriteAllowed: false,
      autoEnableAllowed: false,
      kind: input.kind,
      title,
      sourceRef,
      contentSha256,
      status: 'candidate_pending_review',
      reviewedByActorId: null,
      reviewedAt: null,
      createdAt: now,
    });

    // Verify source document remained 100% untouched
    const sourceDocumentSha256After = computeCanonicalSha256(sourceDocSnapshot);
    if (sourceDocumentSha256Before !== sourceDocumentSha256After) {
      throw new KnowledgeSkillsError(
        'SOURCE_MUTATION_FORBIDDEN',
        '检测到原始文档摘要变化，已中止候选写入。',
        409,
      );
    }

    const aggregate: KnowledgeCandidateAggregate = {
      candidate,
      version: 1,
      topicKey,
      proposedAnswer,
      previousAnswerSummary: input.previousAnswerSummary?.trim() || null,
      sourceDocumentRef: sourceRef,
      sourceDocumentSha256Before,
      sourceDocumentSha256After,
      skillEnabled: false,
      distilledFromExperienceIds: [],
      distilledRule: null,
      reviewNote: null,
      manuallyEnabledByActorId: null,
      manuallyEnabledAt: null,
      executionMode,
      internalSelfUseNotice:
        executionMode === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
      auditTrail: [
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'knowledge_candidate_staged',
          executionMode,
          summary: `新答案「${title}」已进入知识候选区等待人工审核（原始文档未改动、未自动启用）。`,
          now,
        }),
      ],
    };

    this.candidates.set(candidateId, aggregate);
    return deepClone(aggregate);
  }

  // -------------------------------------------------------------------------
  // US-145: Experience-to-Rule Distillation (Strictly Candidate-Only)
  // -------------------------------------------------------------------------

  distillExperienceToRuleCandidate(
    input: DistillExperienceToRuleInput,
  ): KnowledgeCandidateAggregate {
    if (input.mutateSourceDocuments === true) {
      throw new KnowledgeSkillsError(
        'SOURCE_MUTATION_FORBIDDEN',
        '沉淀可复用规则仅写入候选区，严禁修改原始经验记录或源文档。',
        403,
      );
    }
    if (input.autoEnableSkill === true) {
      throw new KnowledgeSkillsError(
        'AUTO_ENABLE_FORBIDDEN',
        '提炼出的经验规则必须经人工审核并手动启用，严禁自动生效。',
        403,
      );
    }

    if (
      !Array.isArray(input.repeatedExperiences) ||
      input.repeatedExperiences.length < 2
    ) {
      throw new KnowledgeSkillsError(
        'VALIDATION_ERROR',
        '提炼可复用规则至少需要 2 条反复出现的经验记录作为依据。',
        422,
      );
    }

    const uniqueExpIds = new Set(
      input.repeatedExperiences.map((e) => e.experienceId.trim()),
    );
    if (uniqueExpIds.size < 2) {
      throw new KnowledgeSkillsError(
        'VALIDATION_ERROR',
        '经验记录编号重复，需至少 2 条独立经验记录才能提炼规则。',
        422,
      );
    }

    const ruleTitle = input.ruleTitle.trim();
    const triggerCondition = input.triggerCondition.trim();
    const recommendedSteps = input.recommendedSteps
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const guardrails = (input.guardrails ?? [])
      .map((g) => g.trim())
      .filter((g) => g.length > 0);

    if (!ruleTitle || !triggerCondition || recommendedSteps.length === 0) {
      throw new KnowledgeSkillsError(
        'VALIDATION_ERROR',
        '规则名称、触发场景与建议步骤均不能为空。',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const executionMode: ExecutionMode =
      input.executionMode ?? 'byos_internal_self_use';
    const evidenceRefs = Array.from(
      new Set(input.repeatedExperiences.map((e) => e.sourceRef.trim())),
    );
    const experienceIds = input.repeatedExperiences.map((e) =>
      e.experienceId.trim(),
    );

    const sourceSnapshotBefore = computeCanonicalSha256(
      input.repeatedExperiences,
    );
    const ruleSha256 = computeCanonicalSha256({
      ruleTitle,
      triggerCondition,
      recommendedSteps,
      guardrails,
      experienceIds,
    });

    const distilledRule: DistilledRulePayload = {
      ruleTitle,
      triggerCondition,
      recommendedSteps,
      guardrails:
        guardrails.length > 0
          ? guardrails
          : ['仅在明确授权范围内应用，执行前由负责人复核'],
      occurrenceCount: input.repeatedExperiences.length,
      evidenceRefs,
      ruleSha256,
    };

    const proposedAnswer = [
      `触发场景：${triggerCondition}`,
      `建议执行步骤：${recommendedSteps.map((s, i) => `${i + 1}. ${s}`).join('；')}`,
      `边界护栏：${distilledRule.guardrails.join('；')}`,
    ].join('\n');

    const candidateId = `cand_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const candidate = KnowledgeCandidateSchema.parse({
      candidateId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      zone: 'candidate_only',
      sourceWriteAllowed: false,
      autoEnableAllowed: false,
      kind: input.kind ?? 'workflow_pattern',
      title: ruleTitle,
      sourceRef: evidenceRefs[0] ?? 'experience_bundle',
      contentSha256: ruleSha256,
      status: 'candidate_pending_review',
      reviewedByActorId: null,
      reviewedAt: null,
      createdAt: now,
    });

    const sourceSnapshotAfter = computeCanonicalSha256(
      input.repeatedExperiences,
    );
    if (sourceSnapshotBefore !== sourceSnapshotAfter) {
      throw new KnowledgeSkillsError(
        'SOURCE_MUTATION_FORBIDDEN',
        '经验源记录发生变动，已中止规则提炼。',
        409,
      );
    }

    const aggregate: KnowledgeCandidateAggregate = {
      candidate,
      version: 1,
      topicKey: input.topicKey.trim() || 'recurring_experience_rule',
      proposedAnswer,
      previousAnswerSummary: `汇总 ${input.repeatedExperiences.length} 次重复经验沉淀`,
      sourceDocumentRef: evidenceRefs.join(', '),
      sourceDocumentSha256Before: sourceSnapshotBefore,
      sourceDocumentSha256After: sourceSnapshotAfter,
      skillEnabled: false,
      distilledFromExperienceIds: experienceIds,
      distilledRule,
      reviewNote: null,
      manuallyEnabledByActorId: null,
      manuallyEnabledAt: null,
      executionMode,
      internalSelfUseNotice:
        executionMode === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
      auditTrail: [
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'experience_rule_distilled',
          executionMode,
          summary: `已从 ${input.repeatedExperiences.length} 条反复经验中提炼候选规则「${ruleTitle}」，停留在候选区等待人工审批（未自动启用）。`,
          now,
        }),
      ],
    };

    this.candidates.set(candidateId, aggregate);
    return deepClone(aggregate);
  }

  reviewKnowledgeCandidate(
    input: ReviewKnowledgeCandidateInput,
  ): KnowledgeCandidateAggregate {
    if (input.autoEnableImmediately === true) {
      throw new KnowledgeSkillsError(
        'AUTO_ENABLE_FORBIDDEN',
        '审核通过仅允许进入待手动启用状态，严禁在审核时自动启用技能或改写原文。',
        403,
      );
    }

    const existing = this.candidates.get(input.candidateId);
    if (
      !existing ||
      existing.candidate.tenantId !== input.tenantId ||
      existing.candidate.projectId !== input.projectId
    ) {
      throw new KnowledgeSkillsError(
        'CANDIDATE_NOT_FOUND',
        'Resource not found',
        404,
      );
    }

    if (existing.version !== input.expectedVersion) {
      throw new KnowledgeSkillsError(
        'VERSION_CONFLICT',
        `候选条目版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    if (input.humanApprovalConfirmed !== true) {
      throw new KnowledgeSkillsError(
        'HUMAN_APPROVAL_REQUIRED',
        '候选区审核操作必须经过明确的人工确认。',
        409,
      );
    }

    const nextStatus =
      input.decision === 'approve_for_manual_enable'
        ? 'approved_for_manual_enable'
        : input.decision === 'reject'
          ? 'rejected'
          : 'archived';

    const now = input.now ?? new Date().toISOString();
    const updatedCandidate = KnowledgeCandidateSchema.parse({
      ...existing.candidate,
      zone: 'candidate_only',
      sourceWriteAllowed: false,
      autoEnableAllowed: false,
      status: KnowledgeCandidateStatusSchema.parse(nextStatus),
      reviewedByActorId: input.reviewerActorId,
      reviewedAt: now,
    });

    const updated: KnowledgeCandidateAggregate = {
      ...existing,
      candidate: updatedCandidate,
      version: existing.version + 1,
      // Explicitly remains false until separate manual enable confirmation
      skillEnabled: false,
      reviewNote: input.reviewNote?.trim() || null,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.reviewerActorId,
          action: 'knowledge_candidate_reviewed',
          executionMode: input.executionMode ?? existing.executionMode,
          summary: `候选条目「${existing.candidate.title}」审核结果为 ${nextStatus}（源文档未改动，技能仍待手动启用）。`,
          now,
        }),
      ],
    };

    this.candidates.set(input.candidateId, updated);
    return deepClone(updated);
  }

  manuallyEnableApprovedCandidate(
    input: ManualEnableCandidateInput,
  ): KnowledgeCandidateAggregate {
    const existing = this.candidates.get(input.candidateId);
    if (
      !existing ||
      existing.candidate.tenantId !== input.tenantId ||
      existing.candidate.projectId !== input.projectId
    ) {
      throw new KnowledgeSkillsError(
        'CANDIDATE_NOT_FOUND',
        'Resource not found',
        404,
      );
    }

    if (existing.version !== input.expectedVersion) {
      throw new KnowledgeSkillsError(
        'VERSION_CONFLICT',
        `候选条目版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    if (existing.candidate.status !== 'approved_for_manual_enable') {
      throw new KnowledgeSkillsError(
        'HUMAN_APPROVAL_REQUIRED',
        '仅已完成人工审核通过的候选条目才允许手动启用。',
        409,
      );
    }

    if (input.explicitHumanEnableConfirmed !== true) {
      throw new KnowledgeSkillsError(
        'HUMAN_APPROVAL_REQUIRED',
        '手动启用操作必须由负责人显式确认。',
        409,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const updated: KnowledgeCandidateAggregate = {
      ...existing,
      version: existing.version + 1,
      skillEnabled: true,
      manuallyEnabledByActorId: input.actorId,
      manuallyEnabledAt: now,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'knowledge_candidate_manually_enabled',
          executionMode: input.executionMode ?? existing.executionMode,
          summary: `负责人已手动启用已审核候选「${existing.candidate.title}」，原始文档依然保持只读未改写。`,
          now,
        }),
      ],
    };

    this.candidates.set(input.candidateId, updated);
    return deepClone(updated);
  }

  getCandidate(
    tenantId: string,
    candidateId: string,
    allowedProjectIds?: ReadonlyArray<string>,
  ): KnowledgeCandidateAggregate | null {
    const item = this.candidates.get(candidateId);
    if (!item || item.candidate.tenantId !== tenantId) {
      return null;
    }
    if (
      allowedProjectIds &&
      !allowedProjectIds.includes(item.candidate.projectId)
    ) {
      return null;
    }
    return deepClone(item);
  }

  listCandidates(
    tenantId: string,
    allowedProjectIds: ReadonlyArray<string>,
  ): KnowledgeCandidateAggregate[] {
    const allowed = new Set(allowedProjectIds);
    return Array.from(this.candidates.values())
      .filter(
        (item) =>
          item.candidate.tenantId === tenantId &&
          allowed.has(item.candidate.projectId),
      )
      .map((item) => deepClone(item));
  }

  // -------------------------------------------------------------------------
  // US-120: Diff-Only Change Viewer
  // -------------------------------------------------------------------------

  computeMonitoredDiff(input: ComputeMonitoredDiffInput): MonitoredChangeDiff {
    const ignoreWhitespaceOnly = input.ignoreWhitespaceOnly ?? true;
    const beforeMap = new Map<string, MonitoredSection>();
    const afterMap = new Map<string, MonitoredSection>();

    for (const sec of input.beforeSections) {
      const parsed = MonitoredSectionSchema.parse(sec);
      beforeMap.set(parsed.sectionKey, parsed);
    }
    for (const sec of input.afterSections) {
      const parsed = MonitoredSectionSchema.parse(sec);
      afterMap.set(parsed.sectionKey, parsed);
    }

    const allKeys = Array.from(
      new Set([...beforeMap.keys(), ...afterMap.keys()]),
    );
    const changes: MonitoredSectionChange[] = [];
    let unchangedSectionCount = 0;

    for (const key of allKeys) {
      const before = beforeMap.get(key);
      const after = afterMap.get(key);

      if (!before && after) {
        const addedLines = splitMeaningfulLines(
          after.content,
          ignoreWhitespaceOnly,
        );
        changes.push({
          sectionKey: key,
          heading: after.heading,
          changeKind: 'added',
          beforeExcerpt: null,
          afterExcerpt: after.content.trim(),
          addedLines,
          removedLines: [],
        });
        continue;
      }

      if (before && !after) {
        const removedLines = splitMeaningfulLines(
          before.content,
          ignoreWhitespaceOnly,
        );
        changes.push({
          sectionKey: key,
          heading: before.heading,
          changeKind: 'removed',
          beforeExcerpt: before.content.trim(),
          afterExcerpt: null,
          addedLines: [],
          removedLines,
        });
        continue;
      }

      if (before && after) {
        const normBefore = normalizeLineForCompare(
          before.content,
          ignoreWhitespaceOnly,
        );
        const normAfter = normalizeLineForCompare(
          after.content,
          ignoreWhitespaceOnly,
        );
        const headingChanged =
          normalizeLineForCompare(before.heading, ignoreWhitespaceOnly) !==
          normalizeLineForCompare(after.heading, ignoreWhitespaceOnly);

        if (normBefore === normAfter && !headingChanged) {
          unchangedSectionCount += 1;
          continue;
        }

        const { addedLines, removedLines } = computeLineDelta(
          before.content,
          after.content,
          ignoreWhitespaceOnly,
        );
        changes.push({
          sectionKey: key,
          heading: after.heading,
          changeKind: 'modified',
          beforeExcerpt: before.content.trim(),
          afterExcerpt: after.content.trim(),
          addedLines,
          removedLines,
        });
      }
    }

    const now = input.now ?? new Date().toISOString();
    const diffId = `diff_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const hasMeaningfulChanges = changes.length > 0;
    const summaryText = hasMeaningfulChanges
      ? `共监测 ${allKeys.length} 个条目，仅 ${changes.length} 项发生实质变化，已自动折叠 ${unchangedSectionCount} 项未变化内容。`
      : `共监测 ${allKeys.length} 个条目，未检测到实质内容变化（已隐藏全部 ${unchangedSectionCount} 项无变化条目）。`;

    const report: MonitoredChangeDiff = {
      diffId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      monitorId: input.monitorId.trim(),
      sourceRef: input.sourceRef.trim(),
      beforeVersionLabel: input.beforeVersionLabel.trim(),
      afterVersionLabel: input.afterVersionLabel.trim(),
      beforeSha256: computeCanonicalSha256(input.beforeSections),
      afterSha256: computeCanonicalSha256(input.afterSections),
      totalMonitoredSections: allKeys.length,
      unchangedSectionCount,
      changedOnlyCount: changes.length,
      hasMeaningfulChanges,
      noisyUnchangedFilteredOut: true,
      changes,
      summaryText,
      computedByActorId: input.actorId,
      computedAt: now,
    };

    this.monitoredDiffs.set(diffId, report);
    return deepClone(report);
  }

  listMonitoredDiffs(
    tenantId: string,
    allowedProjectIds: ReadonlyArray<string>,
  ): MonitoredChangeDiff[] {
    const allowed = new Set(allowedProjectIds);
    return Array.from(this.monitoredDiffs.values())
      .filter((d) => d.tenantId === tenantId && allowed.has(d.projectId))
      .map((d) => deepClone(d));
  }

  // -------------------------------------------------------------------------
  // US-121 & US-135: Skill Registry, Multi-Skill Comparison & Cross-Tool Gaps
  // -------------------------------------------------------------------------

  registerToolProfile(profile: ToolRuntimeProfile): ToolRuntimeProfile {
    const validated = ToolRuntimeProfileSchema.parse(profile);
    this.toolProfiles.set(validated.toolId, validated);
    return deepClone(validated);
  }

  listToolProfiles(): ToolRuntimeProfile[] {
    return Array.from(this.toolProfiles.values()).map((p) => deepClone(p));
  }

  getToolProfile(toolId: string): ToolRuntimeProfile | null {
    const found = this.toolProfiles.get(toolId);
    return found ? deepClone(found) : null;
  }

  registerSkill(input: {
    skillId?: string;
    tenantId: string;
    projectId: string;
    actorId: string;
    name: string;
    summary: string;
    lifecycleStatus?: SkillDefinitionRecord['lifecycleStatus'];
    requiredTools: string[];
    requiredPermissions: string[];
    requiredCapabilities: string[];
    supportedTaskTags: string[];
    supportedExecutionModes: ExecutionMode[];
    activeToolId: string;
    verifiedPassRate?: number;
    reuseCount?: number;
    lastVerifiedAt?: string | null;
    autoEnable?: boolean;
    now?: string;
  }): SkillDefinitionRecord {
    if (input.autoEnable === true) {
      throw new KnowledgeSkillsError(
        'AUTO_ENABLE_FORBIDDEN',
        '新登记的技能不允许跳过人工审核自动启用。',
        403,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const skillId =
      input.skillId?.trim() ||
      `skl_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

    if (this.skills.has(skillId)) {
      throw new KnowledgeSkillsError(
        'DUPLICATE_SKILL_ID',
        `技能标识「${skillId}」已存在。`,
        409,
      );
    }

    const parsed = SkillDefinitionSchema.parse({
      skillId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      name: input.name.trim(),
      summary: input.summary.trim(),
      version: 1,
      lifecycleStatus: input.lifecycleStatus ?? 'draft',
      requiredTools: Array.from(new Set(input.requiredTools)),
      requiredPermissions: Array.from(new Set(input.requiredPermissions)),
      requiredCapabilities: Array.from(new Set(input.requiredCapabilities)),
      supportedTaskTags: Array.from(new Set(input.supportedTaskTags)),
      supportedExecutionModes: Array.from(
        new Set(input.supportedExecutionModes),
      ),
      activeToolId: input.activeToolId.trim(),
      verifiedPassRate: input.verifiedPassRate ?? 0.85,
      reuseCount: input.reuseCount ?? 0,
      lastVerifiedAt: input.lastVerifiedAt ?? null,
      autoEnableAllowed: false,
      createdByActorId: input.actorId,
      createdAt: now,
      updatedAt: now,
    });

    const record: SkillDefinitionRecord = {
      ...parsed,
      auditTrail: [
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'skill_registered',
          executionMode:
            parsed.supportedExecutionModes[0] ?? 'byos_internal_self_use',
          summary: `已登记技能「${parsed.name}」(状态：${parsed.lifecycleStatus})。`,
          now,
        }),
      ],
    };

    this.skills.set(skillId, record);
    return deepClone(record);
  }

  getSkill(
    tenantId: string,
    skillId: string,
    allowedProjectIds?: ReadonlyArray<string>,
  ): SkillDefinitionRecord | null {
    const skill = this.skills.get(skillId);
    if (!skill || skill.tenantId !== tenantId) {
      return null;
    }
    if (allowedProjectIds && !allowedProjectIds.includes(skill.projectId)) {
      return null;
    }
    return deepClone(skill);
  }

  listSkills(
    tenantId: string,
    allowedProjectIds: ReadonlyArray<string>,
  ): SkillDefinitionRecord[] {
    const allowed = new Set(allowedProjectIds);
    return Array.from(this.skills.values())
      .filter((s) => s.tenantId === tenantId && allowed.has(s.projectId))
      .map((s) => deepClone(s));
  }

  updateSkillLifecycleStatus(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    skillId: string;
    expectedVersion: number;
    lifecycleStatus: SkillDefinitionRecord['lifecycleStatus'];
    explicitHumanConfirmed: boolean;
    now?: string;
  }): SkillDefinitionRecord {
    const existing = this.skills.get(input.skillId);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.projectId !== input.projectId
    ) {
      throw new KnowledgeSkillsError(
        'SKILL_NOT_FOUND',
        'Resource not found',
        404,
      );
    }
    if (existing.version !== input.expectedVersion) {
      throw new KnowledgeSkillsError(
        'VERSION_CONFLICT',
        `技能版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }
    if (input.explicitHumanConfirmed !== true) {
      throw new KnowledgeSkillsError(
        'HUMAN_APPROVAL_REQUIRED',
        '变更技能启用或停用状态需要明确的人工确认。',
        409,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const updated: SkillDefinitionRecord = {
      ...existing,
      lifecycleStatus: input.lifecycleStatus,
      version: existing.version + 1,
      updatedAt: now,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'skill_selected',
          executionMode:
            existing.supportedExecutionModes[0] ?? 'byos_internal_self_use',
          summary: `技能「${existing.name}」状态已人工更新为 ${input.lifecycleStatus}。`,
          now,
        }),
      ],
    };

    this.skills.set(input.skillId, updated);
    return deepClone(updated);
  }

  /**
   * US-121: Compare multiple candidate Skills for the same need before choosing which to reuse.
   */
  compareSkillsForNeed(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    needSummary: string;
    requiredTaskTags: string[];
    availableTools: string[];
    grantedPermissions: string[];
    availableCapabilities?: string[];
    candidateSkillIds?: string[];
    now?: string;
  }): MultiSkillComparisonReport {
    const needSummary = input.needSummary.trim();
    const requiredTags = Array.from(
      new Set(
        input.requiredTaskTags
          .map((t) => t.trim().toLowerCase())
          .filter((t) => t.length > 0),
      ),
    );
    if (!needSummary || requiredTags.length === 0) {
      throw new KnowledgeSkillsError(
        'VALIDATION_ERROR',
        '请提供明确的需求说明与至少 1 个需求标签后再进行多技能比选。',
        422,
      );
    }

    const pool = Array.from(this.skills.values()).filter(
      (s) =>
        s.tenantId === input.tenantId &&
        s.projectId === input.projectId &&
        (!input.candidateSkillIds ||
          input.candidateSkillIds.length === 0 ||
          input.candidateSkillIds.includes(s.skillId)),
    );

    if (pool.length < 2) {
      throw new KnowledgeSkillsError(
        'VALIDATION_ERROR',
        '多技能比选至少需要 2 个当前项目下的候选技能。',
        422,
      );
    }

    const availToolsSet = new Set(input.availableTools);
    const grantedPermSet = new Set(input.grantedPermissions);
    const availCapSet = new Set(input.availableCapabilities ?? []);

    const entries: SkillComparisonEntry[] = pool.map((skill) => {
      const skillTagsLower = new Set(
        skill.supportedTaskTags.map((t) => t.toLowerCase()),
      );
      const matchedTags = requiredTags.filter((t) => skillTagsLower.has(t));
      const taskCoverageScore = Math.round(
        (matchedTags.length / requiredTags.length) * 100,
      );

      const missingTools = skill.requiredTools.filter(
        (t) => !availToolsSet.has(t),
      );
      const missingPermissions = skill.requiredPermissions.filter(
        (p) => !grantedPermSet.has(p),
      );
      const missingCapabilities =
        input.availableCapabilities !== undefined
          ? skill.requiredCapabilities.filter((c) => !availCapSet.has(c))
          : [];

      const totalReqs =
        skill.requiredTools.length +
        skill.requiredPermissions.length +
        (input.availableCapabilities !== undefined
          ? skill.requiredCapabilities.length
          : 0);
      const missingTotal =
        missingTools.length +
        missingPermissions.length +
        missingCapabilities.length;
      const capabilityReadyScore =
        totalReqs === 0
          ? 100
          : Math.round(((totalReqs - missingTotal) / totalReqs) * 100);

      const lifecycleMultiplier =
        skill.lifecycleStatus === 'active'
          ? 1
          : skill.lifecycleStatus === 'draft'
            ? 0.72
            : 0.35;
      const reliabilityScore = Math.round(
        skill.verifiedPassRate * 100 * lifecycleMultiplier,
      );
      const reuseMaturityScore = Math.min(100, skill.reuseCount * 5);

      const overallScore = Math.round(
        taskCoverageScore * 0.4 +
          capabilityReadyScore * 0.3 +
          reliabilityScore * 0.2 +
          reuseMaturityScore * 0.1,
      );

      const pros: string[] = [];
      const cons: string[] = [];

      if (taskCoverageScore === 100) {
        pros.push('完整覆盖全部需求标签');
      } else if (taskCoverageScore >= 50) {
        pros.push(`覆盖 ${matchedTags.length}/${requiredTags.length} 项核心需求`);
      } else {
        cons.push('需求标签覆盖度偏低');
      }

      if (missingTotal === 0) {
        pros.push('当前工具与权限全部就绪，可直接复用');
      } else {
        if (missingTools.length > 0) {
          cons.push(`缺少工具：${missingTools.join('、')}`);
        }
        if (missingPermissions.length > 0) {
          cons.push(`缺少权限：${missingPermissions.join('、')}`);
        }
        if (missingCapabilities.length > 0) {
          cons.push(`缺少运行能力：${missingCapabilities.join('、')}`);
        }
      }

      if (skill.lifecycleStatus === 'active') {
        pros.push(`已正式启用，历史验证通过率 ${Math.round(skill.verifiedPassRate * 100)}%`);
      } else if (skill.lifecycleStatus === 'deprecated') {
        cons.push('该技能已标记弃用，不建议继续复用');
      } else {
        cons.push('仍处于草稿状态，尚未正式验证启用');
      }

      const recommendation: SkillComparisonEntry['recommendation'] =
        skill.lifecycleStatus === 'deprecated' || taskCoverageScore < 50
          ? 'not_recommended'
          : missingTotal === 0 && skill.lifecycleStatus === 'active'
            ? 'recommended_reuse'
            : 'reusable_with_gaps';

      return {
        skillId: skill.skillId,
        name: skill.name,
        lifecycleStatus: skill.lifecycleStatus,
        activeToolId: skill.activeToolId,
        taskCoverageScore,
        capabilityReadyScore,
        reliabilityScore,
        reuseMaturityScore,
        overallScore,
        missingTools,
        missingPermissions,
        missingCapabilities,
        recommendation,
        pros,
        cons,
      };
    });

    entries.sort((a, b) => b.overallScore - a.overallScore);
    const best =
      entries.find((e) => e.recommendation === 'recommended_reuse') ??
      entries.find((e) => e.recommendation === 'reusable_with_gaps') ??
      null;

    const now = input.now ?? new Date().toISOString();
    const comparisonId = `cmp_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

    const report: MultiSkillComparisonReport = {
      comparisonId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      needSummary,
      requiredTaskTags: requiredTags,
      recommendedSkillId: best?.skillId ?? null,
      selectionRequiresHumanConfirm: true,
      entries,
      comparisonSummary: best
        ? `已对比 ${entries.length} 个候选技能，建议优先复用「${best.name}」（综合评分 ${best.overallScore}），最终选用需人工确认。`
        : `已对比 ${entries.length} 个候选技能，当前暂无可直接复用的合格技能，请先补齐能力或新建方案。`,
      createdByActorId: input.actorId,
      createdAt: now,
    };

    this.comparisons.set(comparisonId, report);
    return deepClone(report);
  }

  selectSkillForReuse(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    comparisonId: string;
    selectedSkillId: string;
    rationale: string;
    explicitHumanConfirmed: boolean;
    now?: string;
  }): SkillSelectionRecord {
    if (input.explicitHumanConfirmed !== true) {
      throw new KnowledgeSkillsError(
        'HUMAN_APPROVAL_REQUIRED',
        '多技能比选后的复用决定必须由人工显式确认。',
        409,
      );
    }

    const comparison = this.comparisons.get(input.comparisonId);
    if (
      !comparison ||
      comparison.tenantId !== input.tenantId ||
      comparison.projectId !== input.projectId
    ) {
      throw new KnowledgeSkillsError(
        'SKILL_NOT_FOUND',
        'Resource not found',
        404,
      );
    }

    const skill = this.skills.get(input.selectedSkillId);
    if (
      !skill ||
      skill.tenantId !== input.tenantId ||
      skill.projectId !== input.projectId
    ) {
      throw new KnowledgeSkillsError(
        'SKILL_NOT_FOUND',
        'Resource not found',
        404,
      );
    }

    const rationale = input.rationale.trim();
    if (!rationale) {
      throw new KnowledgeSkillsError(
        'VALIDATION_ERROR',
        '请填写选用该技能的判断依据。',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const record: SkillSelectionRecord = {
      selectionId: `sel_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      comparisonId: input.comparisonId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      selectedSkillId: skill.skillId,
      selectedSkillName: skill.name,
      selectedByActorId: input.actorId,
      rationale,
      explicitHumanConfirmed: true,
      selectedAt: now,
    };

    // Increment reuse counter on selected skill
    this.skills.set(skill.skillId, {
      ...skill,
      reuseCount: skill.reuseCount + 1,
      updatedAt: now,
      auditTrail: [
        ...skill.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'skill_selected',
          executionMode:
            skill.supportedExecutionModes[0] ?? 'byos_internal_self_use',
          summary: `经多技能比选 ${input.comparisonId} 人工确认复用「${skill.name}」。`,
          now,
        }),
      ],
    });

    this.selections.set(record.selectionId, record);
    return deepClone(record);
  }

  /**
   * US-135: Detect missing permissions, tools, capabilities, and execution mode
   * mismatches BEFORE switching a Skill to another tool runtime.
   */
  detectCrossToolCapabilityGaps(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    skillId: string;
    targetToolId: string;
    sourceToolProfileOverride?: ToolRuntimeProfile;
    targetToolProfileOverride?: ToolRuntimeProfile;
    now?: string;
  }): CrossToolCapabilityGapReport {
    const skill = this.skills.get(input.skillId);
    if (
      !skill ||
      skill.tenantId !== input.tenantId ||
      skill.projectId !== input.projectId
    ) {
      throw new KnowledgeSkillsError(
        'SKILL_NOT_FOUND',
        'Resource not found',
        404,
      );
    }

    const sourceProfile =
      input.sourceToolProfileOverride ??
      this.toolProfiles.get(skill.activeToolId) ?? {
        toolId: skill.activeToolId,
        displayName: skill.activeToolId,
        executionMode: skill.supportedExecutionModes[0] ?? 'byos_internal_self_use',
        availableTools: skill.requiredTools,
        grantedPermissions: skill.requiredPermissions,
        supportedCapabilities: skill.requiredCapabilities,
      };

    const targetProfile =
      input.targetToolProfileOverride ??
      this.toolProfiles.get(input.targetToolId);
    if (!targetProfile) {
      throw new KnowledgeSkillsError(
        'VALIDATION_ERROR',
        `未找到目标工具配置「${input.targetToolId}」。`,
        422,
      );
    }

    const targetTools = new Set(targetProfile.availableTools);
    const targetPerms = new Set(targetProfile.grantedPermissions);
    const targetCaps = new Set(targetProfile.supportedCapabilities);

    const missingTools: CapabilityGapItem[] = skill.requiredTools
      .filter((t) => !targetTools.has(t))
      .map((t) => ({
        kind: 'tool',
        key: t,
        severity: 'blocking',
        message: `目标工具「${targetProfile.displayName}」缺少必需工具：${t}`,
      }));

    const missingPermissions: CapabilityGapItem[] = skill.requiredPermissions
      .filter((p) => !targetPerms.has(p))
      .map((p) => ({
        kind: 'permission',
        key: p,
        severity: 'blocking',
        message: `目标工具「${targetProfile.displayName}」缺少必需权限：${p}`,
      }));

    const missingCapabilities: CapabilityGapItem[] = skill.requiredCapabilities
      .filter((c) => !targetCaps.has(c))
      .map((c) => ({
        kind: 'capability',
        key: c,
        severity: 'blocking',
        message: `目标工具「${targetProfile.displayName}」不支持所需运行能力：${c}`,
      }));

    const executionModeCompatible = skill.supportedExecutionModes.includes(
      targetProfile.executionMode,
    );

    const remediationChecklist: string[] = [];
    for (const gap of missingTools) {
      remediationChecklist.push(`在目标工具中开通或绑定工具「${gap.key}」`);
    }
    for (const gap of missingPermissions) {
      remediationChecklist.push(`由管理员向目标工具补充授予权限「${gap.key}」`);
    }
    for (const gap of missingCapabilities) {
      remediationChecklist.push(`确认目标工具启用能力「${gap.key}」或改选兼容工具`);
    }
    if (!executionModeCompatible) {
      remediationChecklist.push(
        `目标工具执行模式（${targetProfile.executionMode}）不在该技能允许列表中，请先完成模式审批或切换通道`,
      );
    }

    const totalBlockingGaps =
      missingTools.length +
      missingPermissions.length +
      missingCapabilities.length +
      (executionModeCompatible ? 0 : 1);
    const switchReady = totalBlockingGaps === 0;
    const blockingSwitch = !switchReady;

    const now = input.now ?? new Date().toISOString();
    const gapReportId = `gap_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

    const report: CrossToolCapabilityGapReport = {
      gapReportId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      skillId: skill.skillId,
      skillName: skill.name,
      sourceToolId: sourceProfile.toolId,
      sourceToolName: sourceProfile.displayName,
      targetToolId: targetProfile.toolId,
      targetToolName: targetProfile.displayName,
      switchReady,
      blockingSwitch,
      executionModeCompatible,
      missingTools,
      missingPermissions,
      missingCapabilities,
      remediationChecklist,
      summaryText: switchReady
        ? `切换前体检通过：「${targetProfile.displayName}」满足「${skill.name}」的全部工具与权限要求，可安全切换。`
        : `切换已拦截：「${targetProfile.displayName}」存在 ${totalBlockingGaps} 项能力/权限缺口，请先补齐后再切换。`,
      checkedByActorId: input.actorId,
      checkedAt: now,
    };

    this.gapReports.set(gapReportId, report);
    return deepClone(report);
  }

  attemptSkillToolSwitch(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    skillId: string;
    targetToolId: string;
    expectedVersion: number;
    targetToolProfileOverride?: ToolRuntimeProfile;
    now?: string;
  }): SkillToolSwitchResult {
    const existing = this.skills.get(input.skillId);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.projectId !== input.projectId
    ) {
      throw new KnowledgeSkillsError(
        'SKILL_NOT_FOUND',
        'Resource not found',
        404,
      );
    }

    if (existing.version !== input.expectedVersion) {
      throw new KnowledgeSkillsError(
        'VERSION_CONFLICT',
        `技能版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const gapReport = this.detectCrossToolCapabilityGaps({
      tenantId: input.tenantId,
      projectId: input.projectId,
      actorId: input.actorId,
      skillId: input.skillId,
      targetToolId: input.targetToolId,
      targetToolProfileOverride: input.targetToolProfileOverride,
      now,
    });

    if (gapReport.blockingSwitch) {
      this.skills.set(existing.skillId, {
        ...existing,
        auditTrail: [
          ...existing.auditTrail,
          this.makeAudit({
            tenantId: input.tenantId,
            projectId: input.projectId,
            actorId: input.actorId,
            action: 'skill_tool_switch_blocked',
            executionMode:
              existing.supportedExecutionModes[0] ?? 'byos_internal_self_use',
            summary: gapReport.summaryText,
            now,
          }),
        ],
      });
      throw new KnowledgeSkillsError(
        'CAPABILITY_GAP_BLOCKED',
        gapReport.summaryText,
        409,
        { gapReport },
      );
    }

    const updated: SkillDefinitionRecord = {
      ...existing,
      activeToolId: input.targetToolId,
      version: existing.version + 1,
      updatedAt: now,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'skill_tool_switched',
          executionMode:
            existing.supportedExecutionModes[0] ?? 'byos_internal_self_use',
          summary: `能力缺口核查通过，已将技能「${existing.name}」从 ${gapReport.sourceToolName} 切换至 ${gapReport.targetToolName}。`,
          now,
        }),
      ],
    };

    this.skills.set(existing.skillId, updated);
    return {
      switched: true,
      skill: deepClone(updated),
      gapReport,
    };
  }

  listComparisons(
    tenantId: string,
    allowedProjectIds: ReadonlyArray<string>,
  ): MultiSkillComparisonReport[] {
    const allowed = new Set(allowedProjectIds);
    return Array.from(this.comparisons.values())
      .filter((c) => c.tenantId === tenantId && allowed.has(c.projectId))
      .map((c) => deepClone(c));
  }

  listGapReports(
    tenantId: string,
    allowedProjectIds: ReadonlyArray<string>,
  ): CrossToolCapabilityGapReport[] {
    const allowed = new Set(allowedProjectIds);
    return Array.from(this.gapReports.values())
      .filter((g) => g.tenantId === tenantId && allowed.has(g.projectId))
      .map((g) => deepClone(g));
  }
}

// ---------------------------------------------------------------------------
// Seeded Singleton (Synthetic SME Demo Data)
// ---------------------------------------------------------------------------

function createSeededKnowledgeSkillsService(): KnowledgeSkillsService {
  const service = new KnowledgeSkillsService();
  const seededAt = '2026-12-27T10:15:00.000Z';

  // Seed tool runtime profiles (for US-135)
  service.registerToolProfile({
    toolId: 'tool_byok_enterprise',
    displayName: '企业模型直连通道',
    executionMode: 'byok',
    availableTools: [
      'opportunity.verify',
      'evidence.read',
      'deliverable.render',
      'knowledge.diff',
    ],
    grantedPermissions: [
      'evidence:read_only',
      'opportunity:verify',
      'deliverable:draft',
      'knowledge:stage_candidate',
    ],
    supportedCapabilities: [
      'structured_json',
      'raw_ticket_capture',
      'read_only_sql',
    ],
  });

  service.registerToolProfile({
    toolId: 'tool_internal_desktop',
    displayName: '本地订阅客户端',
    executionMode: 'byos_internal_self_use',
    availableTools: ['opportunity.verify', 'evidence.read', 'knowledge.diff'],
    grantedPermissions: ['evidence:read_only', 'opportunity:verify'],
    supportedCapabilities: ['structured_json'],
  });

  service.registerToolProfile({
    toolId: 'tool_private_n1x',
    displayName: '私有算力节点',
    executionMode: 'n1x_vllm',
    availableTools: ['evidence.read', 'knowledge.diff'],
    grantedPermissions: ['evidence:read_only'],
    supportedCapabilities: ['structured_json', 'local_inference'],
  });

  // Seed US-119 knowledge candidate
  service.stageKnowledgeCandidate({
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    actorId: 'approver_a',
    kind: 'knowledge_snippet',
    topicKey: 'quote_tax_clause',
    title: '含税与未税报价口径差异说明（新答案候选）',
    sourceRef: 'doc_quote_faq_v2',
    proposedAnswer:
      '对外单页与正式报价单必须同时标明 13% 增值税含税总额与未税基价，避免客户财务复核退回。',
    previousAnswerSummary: '旧版知识库仅填写未税总额。',
    executionMode: 'byos_internal_self_use',
    now: seededAt,
  });

  // Seed US-145 distilled rule candidate
  service.distillExperienceToRuleCandidate({
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    actorId: 'approver_a',
    topicKey: 'missing_buyer_signoff',
    ruleTitle: '缺买单人签字时自动阻断外发并列待补清单',
    triggerCondition: '报价核查发现买单人未签认或纪要超过 14 天未更新',
    recommendedSteps: [
      '标红缺失签认项与过期日期',
      '生成待补证据清单发回项目负责人',
      '保持对外交付为只读草稿，严禁外发',
    ],
    guardrails: ['不改写原始商机记录', '需负责人人工复核后方可手动启用'],
    repeatedExperiences: [
      {
        experienceId: 'exp_synth_001',
        sourceRef: 'opp_alpha_001',
        observation: '首次因缺少采购总监签字导致一页纸返工',
        occurredAt: '2026-12-20T09:00:00.000Z',
      },
      {
        experienceId: 'exp_synth_002',
        sourceRef: 'opp_alpha_002',
        observation: '第二次因沿用过期会议纪要导致参数不一致',
        occurredAt: '2026-12-25T11:30:00.000Z',
      },
    ],
    kind: 'workflow_pattern',
    executionMode: 'byos_internal_self_use',
    now: seededAt,
  });

  // Seed US-120 monitored change diff
  service.computeMonitoredDiff({
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    actorId: 'approver_a',
    monitorId: 'mon_quote_policy_01',
    sourceRef: 'policy_pricing_guide',
    beforeVersionLabel: '2026-12-20 快照',
    afterVersionLabel: '2026-12-27 快照',
    beforeSections: [
      {
        sectionKey: 'intro',
        heading: '适用范围',
        content: '适用于华东区标准工业设备售前报价审核。',
      },
      {
        sectionKey: 'payment',
        heading: '付款节奏',
        content: '签约预付 30%，发货前付 50%，验收后付 20%。',
      },
      {
        sectionKey: 'sla',
        heading: '交付周期',
        content: '标准品 15 个工作日内发货。',
      },
    ],
    afterSections: [
      {
        sectionKey: 'intro',
        heading: '适用范围',
        content: '适用于华东区标准工业设备售前报价审核。',
      },
      {
        sectionKey: 'payment',
        heading: '付款节奏',
        content: '签约预付 35%，发货前付 45%，验收后 15 日内付清 20%。',
      },
      {
        sectionKey: 'sla',
        heading: '交付周期',
        content: '标准品 15 个工作日内发货。',
      },
      {
        sectionKey: 'signoff',
        heading: '签认要求',
        content: '折扣超过 8% 须由财务与业务双签确认。',
      },
    ],
    now: seededAt,
  });

  // Seed US-121 / US-135 governed skills
  service.registerSkill({
    skillId: 'skl_synth_quote_verify',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    actorId: 'approver_a',
    name: '商机报价冲突核查技能',
    summary: '核对多版本报价单金额、税率与签字缺口，输出可复核清单。',
    lifecycleStatus: 'active',
    requiredTools: ['opportunity.verify', 'evidence.read'],
    requiredPermissions: ['evidence:read_only', 'opportunity:verify'],
    requiredCapabilities: ['structured_json', 'read_only_sql'],
    supportedTaskTags: ['quote_check', 'conflict_audit', 'signoff_verify'],
    supportedExecutionModes: ['byok', 'byos_internal_self_use'],
    activeToolId: 'tool_byok_enterprise',
    verifiedPassRate: 0.96,
    reuseCount: 18,
    lastVerifiedAt: seededAt,
    now: seededAt,
  });

  service.registerSkill({
    skillId: 'skl_synth_quote_draft_lite',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    actorId: 'approver_a',
    name: '轻量报价摘要技能',
    summary: '快速提炼报价要点与交付周期，不含深度证据冲突核查。',
    lifecycleStatus: 'active',
    requiredTools: ['evidence.read'],
    requiredPermissions: ['evidence:read_only'],
    requiredCapabilities: ['structured_json'],
    supportedTaskTags: ['quote_check', 'summary_brief'],
    supportedExecutionModes: ['byok', 'byos_internal_self_use', 'n1x_vllm'],
    activeToolId: 'tool_internal_desktop',
    verifiedPassRate: 0.88,
    reuseCount: 9,
    lastVerifiedAt: seededAt,
    now: seededAt,
  });

  service.registerSkill({
    skillId: 'skl_synth_quote_legacy',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    actorId: 'approver_a',
    name: '旧版人工报价核对脚本',
    summary: '早期版本核对模板，缺少最新含税口径与签认校验。',
    lifecycleStatus: 'deprecated',
    requiredTools: ['evidence.read', 'deliverable.render'],
    requiredPermissions: ['evidence:read_only', 'deliverable:draft'],
    requiredCapabilities: ['structured_json'],
    supportedTaskTags: ['quote_check'],
    supportedExecutionModes: ['byok'],
    activeToolId: 'tool_byok_enterprise',
    verifiedPassRate: 0.62,
    reuseCount: 4,
    lastVerifiedAt: null,
    now: seededAt,
  });

  return service;
}

const GLOBAL_KNOWLEDGE_SKILLS_KEY = Symbol.for(
  'opcorbit.harness.knowledgeSkillsService.w3s2',
);

function getGlobalKnowledgeStore(): Record<
  symbol,
  KnowledgeSkillsService | undefined
> {
  return globalThis as unknown as Record<
    symbol,
    KnowledgeSkillsService | undefined
  >;
}

export function getKnowledgeSkillsService(): KnowledgeSkillsService {
  const store = getGlobalKnowledgeStore();
  if (!store[GLOBAL_KNOWLEDGE_SKILLS_KEY]) {
    store[GLOBAL_KNOWLEDGE_SKILLS_KEY] = createSeededKnowledgeSkillsService();
  }
  return store[GLOBAL_KNOWLEDGE_SKILLS_KEY]!;
}

export function resetKnowledgeSkillsService(
  customService?: KnowledgeSkillsService,
): KnowledgeSkillsService {
  const store = getGlobalKnowledgeStore();
  const next = customService ?? createSeededKnowledgeSkillsService();
  store[GLOBAL_KNOWLEDGE_SKILLS_KEY] = next;
  return next;
}
