import { isoRandomUUID as randomUUID, isoSha256HexUtf8 } from './iso-crypto';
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
  SessionForkOrCompressionSchema,
  WorkOutcomeRecordSchema,
  type SessionForkOrCompression,
  type WorkOutcomeRecord,
} from '@contracts/extended-w3';

// ---------------------------------------------------------------------------
// Error Model
// ---------------------------------------------------------------------------

export type TemplatesCollabErrorCode =
  | 'OUTCOME_NOT_FOUND'
  | 'SOURCE_MUTATION_FORBIDDEN'
  | 'FOLLOWUP_CONFLATION_FORBIDDEN'
  | 'HABIT_MEMORY_SCOPE_VIOLATION'
  | 'HABIT_MEMORY_BOT_UNAUTHORIZED'
  | 'HABIT_MEMORY_NOT_FOUND'
  | 'TEMPLATE_SECRET_OR_PRIVILEGE_LEAK'
  | 'TEMPLATE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'VALIDATION_ERROR'
  | 'TENANT_PROJECT_FORBIDDEN';

export class TemplatesCollabError extends Error {
  readonly code: TemplatesCollabErrorCode;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: TemplatesCollabErrorCode,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'TemplatesCollabError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

// ---------------------------------------------------------------------------
// Deterministic Hashing & Secret Sanitization Helpers
// ---------------------------------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
    const val = record[key];
    if (val !== undefined) {
      sorted[key] = canonicalize(val);
    }
  }
  return sorted;
}

export function computeCanonicalSha256(payload: unknown): string {
  const canonicalJson = JSON.stringify(canonicalize(payload));
  return isoSha256HexUtf8(canonicalJson);
}

const SECRET_DETECTION_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'openai_or_api_sk_key', regex: /\bsk-[A-Za-z0-9_-]{12,}\b/g },
  { label: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9._~+/-]{10,}=*\b/gi },
  { label: 'private_key_block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { label: 'cookie_session_value', regex: /\bopcorbit_session=[A-Za-z0-9._-]{8,}\b/gi },
  {
    label: 'inline_secret_assignment',
    regex: /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|passwd|client[_-]?secret)\s*[:=]\s*['"]?[A-Za-z0-9._~/+=-]{6,}['"]?/gi,
  },
];

export function detectSensitiveSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const entry of SECRET_DETECTION_PATTERNS) {
    entry.regex.lastIndex = 0;
    if (entry.regex.test(text)) {
      hits.push(entry.label);
    }
  }
  return hits;
}

export function stripInlineSecrets(text: string): {
  sanitized: string;
  strippedCount: number;
} {
  let sanitized = text;
  let strippedCount = 0;
  for (const entry of SECRET_DETECTION_PATTERNS) {
    entry.regex.lastIndex = 0;
    sanitized = sanitized.replace(entry.regex, () => {
      strippedCount += 1;
      return '[REDACTED_CREDENTIAL]';
    });
  }
  return { sanitized, strippedCount };
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// Audit Entry Schema
// ---------------------------------------------------------------------------

export interface TemplatesCollabAuditEntry {
  auditId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  action:
    | 'outcome_designated'
    | 'outcome_revised'
    | 'outcome_followup_linked_separately'
    | 'habit_memory_created'
    | 'habit_memory_bot_granted'
    | 'habit_memory_bot_revoked'
    | 'habit_memory_archived'
    | 'collab_template_saved'
    | 'collab_template_updated'
    | 'collab_template_manual_launch_prepared';
  executionMode: ExecutionMode;
  internalSelfUseNotice: string | null;
  summary: string;
  recordedAt: string;
}

// ---------------------------------------------------------------------------
// US-050: Versioned Outcome Designation (Separate from Follow-ups, Zero Source Ledger Mutation)
// ---------------------------------------------------------------------------

export const OutcomeVersionSnapshotSchema = z.object({
  version: z.number().int().positive(),
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(2000),
  resultBody: z.string().min(1).max(16000),
  contentSha256: Sha256HexSchema,
  sourceResultDigestSha256: Sha256HexSchema,
  designatedByActorId: ActorIdSchema,
  changeNote: z.string().min(1).max(400),
  designatedAt: IsoTimestampSchema,
});

export type OutcomeVersionSnapshot = z.infer<typeof OutcomeVersionSnapshotSchema>;

export const DesignatedOutcomeAggregateSchema = z.object({
  outcome: WorkOutcomeRecordSchema,
  version: z.number().int().positive(),
  designationCategory: z.literal('work_outcome'),
  separateFromFollowUps: z.literal(true),
  linkedFollowUpIds: z.array(z.string().min(3).max(128)),
  sourceBotId: z.string().min(3).max(128),
  sourceLedgerImmutable: z.literal(true),
  sourceLedgerDigestBefore: Sha256HexSchema,
  sourceLedgerDigestAfter: Sha256HexSchema,
  executionMode: ExecutionModeSchema,
  internalSelfUseNotice: z.string().nullable(),
  versions: z.array(OutcomeVersionSnapshotSchema).min(1),
  auditTrail: z.array(z.any()),
});

export interface DesignatedOutcomeAggregate {
  outcome: WorkOutcomeRecord;
  version: number;
  designationCategory: 'work_outcome';
  separateFromFollowUps: true;
  linkedFollowUpIds: string[];
  sourceBotId: string;
  sourceLedgerImmutable: true;
  sourceLedgerDigestBefore: string;
  sourceLedgerDigestAfter: string;
  executionMode: ExecutionMode;
  internalSelfUseNotice: string | null;
  versions: OutcomeVersionSnapshot[];
  auditTrail: TemplatesCollabAuditEntry[];
}

export interface DesignateBotResultAsOutcomeInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  sourceBotId: string;
  sourceKind: WorkOutcomeRecord['sourceKind'];
  sourceId: string;
  title: string;
  summary: string;
  resultBody: string;
  status?: 'draft' | 'awaiting_confirmation' | 'completed';
  /** Caller-supplied read-only snapshot of the source ledger used to verify zero mutation. */
  sourceLedgerSnapshot?: Readonly<Record<string, unknown>>;
  /** Explicitly disallowed; passing true triggers SOURCE_MUTATION_FORBIDDEN (403). */
  mutateSourceLedger?: boolean;
  /** Explicitly disallowed; passing 'open_followup' or followUpDueAt triggers FOLLOWUP_CONFLATION_FORBIDDEN (422). */
  conflateAsFollowUp?: boolean;
  executionMode?: ExecutionMode;
  changeNote?: string;
  now?: string;
}

export interface ReviseOutcomeDesignationInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  outcomeId: string;
  expectedVersion: number;
  title?: string;
  summary?: string;
  resultBody?: string;
  status?: 'draft' | 'awaiting_confirmation' | 'completed' | 'archived';
  changeNote: string;
  sourceLedgerSnapshot?: Readonly<Record<string, unknown>>;
  mutateSourceLedger?: boolean;
  now?: string;
}

// ---------------------------------------------------------------------------
// US-089: Scoped Habit Memory (Authorized Bots Only, Zero Cross-Tenant/Opp Leak)
// ---------------------------------------------------------------------------

export const HabitMemoryScopeKindSchema = z.enum([
  'conversation_only',
  'project_only',
  'opportunity_only',
]);

export type HabitMemoryScopeKind = z.infer<typeof HabitMemoryScopeKindSchema>;

export const HabitMemoryStatusSchema = z.enum(['active', 'archived']);

export const ScopedHabitMemorySchema = z.object({
  memoryId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  ownerActorId: ActorIdSchema,
  scopeKind: HabitMemoryScopeKindSchema,
  scopeId: z.string().min(3).max(128),
  title: z.string().min(1).max(160),
  habitInstructions: z.string().min(1).max(4000),
  authorizedBotIds: z.array(z.string().min(3).max(128)).min(1),
  allowCrossTenantSharing: z.literal(false),
  allowCrossOpportunitySharing: z.literal(false),
  status: HabitMemoryStatusSchema,
  version: z.number().int().positive(),
  contentSha256: Sha256HexSchema,
  pinnedOperation: SessionForkOrCompressionSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

export interface ScopedHabitMemoryRecord
  extends z.infer<typeof ScopedHabitMemorySchema> {
  auditTrail: TemplatesCollabAuditEntry[];
}

export interface BotOwnershipBinding {
  botId: string;
  tenantId: string;
  projectId: string;
}

export interface CreateScopedHabitMemoryInput {
  tenantId: string;
  projectId: string;
  ownerActorId: string;
  scopeKind: HabitMemoryScopeKind;
  scopeId: string;
  sourceConversationId?: string;
  title: string;
  habitInstructions: string;
  authorizedBotIds: string[];
  /** Optional ownership directory to strictly validate target bots belong to same tenant & project. */
  botDirectory?: ReadonlyArray<BotOwnershipBinding>;
  executionMode?: ExecutionMode;
  now?: string;
}

export interface ResolveHabitMemoriesQuery {
  tenantId: string;
  projectId: string;
  botId: string;
  opportunityId?: string | null;
  conversationId?: string | null;
}

// ---------------------------------------------------------------------------
// US-112: Reusable Collaboration Workflow Template (Strips Permissions/History/Secrets)
// ---------------------------------------------------------------------------

export const CollabTemplateStepSchema = z.object({
  stepOrder: z.number().int().positive(),
  stepKey: z.string().min(2).max(64),
  title: z.string().min(1).max(160),
  roleLabel: z.string().min(1).max(120),
  instructionTemplate: z.string().min(1).max(4000),
  expectedOutputFormat: z.string().min(1).max(400),
  requiresHumanGate: z.boolean(),
});

export type CollabTemplateStep = z.infer<typeof CollabTemplateStepSchema>;

export const CollabTemplateSanitizationReportSchema = z.object({
  stripPermissions: z.literal(true),
  stripConversationHistory: z.literal(true),
  stripSecretsAndCredentials: z.literal(true),
  strippedPermissionsCount: z.number().int().nonnegative(),
  strippedHistoryCount: z.number().int().nonnegative(),
  strippedSecretsCount: z.number().int().nonnegative(),
  retainedGrantIds: z.array(z.never()).max(0),
  retainedHistoryTurnIds: z.array(z.never()).max(0),
  retainedCredentialRefs: z.array(z.never()).max(0),
});

export type CollabTemplateSanitizationReport = z.infer<
  typeof CollabTemplateSanitizationReportSchema
>;

export interface CollaborationWorkflowTemplate {
  templateId: string;
  tenantId: string;
  projectId: string;
  createdByActorId: string;
  name: string;
  description: string;
  steps: CollabTemplateStep[];
  version: number;
  templateSha256: string;
  autoStartAllowed: false;
  requiresExplicitUserStart: true;
  sanitizationReport: CollabTemplateSanitizationReport;
  contractOperation: SessionForkOrCompression;
  createdAt: string;
  updatedAt: string;
  auditTrail: TemplatesCollabAuditEntry[];
}

export interface SaveCollaborationTemplateInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  sourceConversationId?: string;
  name: string;
  description: string;
  steps: Array<{
    stepKey: string;
    title: string;
    roleLabel: string;
    instructionTemplate: string;
    expectedOutputFormat: string;
    requiresHumanGate?: boolean;
  }>;
  /** Source runtime artifacts passed in from a live run — MUST be 100% stripped. */
  sourceGrantIds?: string[];
  sourceHistoryTurnIds?: string[];
  sourceCredentialRefs?: string[];
  sourceTranscriptExcerpt?: string | null;
  /** Explicitly forbidden flags: attempting to retain any of these throws 403. */
  retainPermissions?: boolean;
  retainHistory?: boolean;
  retainSecrets?: boolean;
  autoStartOnSave?: boolean;
  executionMode?: ExecutionMode;
  now?: string;
}

export interface ManualLaunchPlanFromTemplate {
  launchPlanId: string;
  templateId: string;
  templateVersion: number;
  tenantId: string;
  projectId: string;
  requestedByActorId: string;
  autoStarted: false;
  requiresExplicitConfirm: true;
  inheritedGrantIds: never[];
  inheritedHistoryTurnIds: never[];
  inheritedCredentialRefs: never[];
  steps: CollabTemplateStep[];
  preparedAt: string;
}

// ---------------------------------------------------------------------------
// Service Implementation
// ---------------------------------------------------------------------------

export class TemplatesCollabService {
  private readonly outcomes = new Map<string, DesignatedOutcomeAggregate>();
  private readonly habitMemories = new Map<string, ScopedHabitMemoryRecord>();
  private readonly collabTemplates = new Map<
    string,
    CollaborationWorkflowTemplate
  >();

  private makeAudit(params: {
    tenantId: string;
    projectId: string;
    actorId: string;
    action: TemplatesCollabAuditEntry['action'];
    executionMode: ExecutionMode;
    summary: string;
    now: string;
  }): TemplatesCollabAuditEntry {
    return {
      auditId: `aud_tc_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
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
  // US-050: Versioned Outcome Designation
  // -------------------------------------------------------------------------

  designateBotResultAsOutcome(
    input: DesignateBotResultAsOutcomeInput,
  ): DesignatedOutcomeAggregate {
    if (input.mutateSourceLedger === true) {
      throw new TemplatesCollabError(
        'SOURCE_MUTATION_FORBIDDEN',
        '定为工作成果仅创建版本化快照，严禁改写原始台账或来源记录。',
        403,
      );
    }

    if (input.conflateAsFollowUp === true) {
      throw new TemplatesCollabError(
        'FOLLOWUP_CONFLATION_FORBIDDEN',
        '工作成果定版必须与待跟进事项独立管理，不得合并写入待跟进状态。',
        422,
      );
    }

    const title = input.title.trim();
    const summary = input.summary.trim();
    const resultBody = input.resultBody.trim();
    if (!title || !summary || !resultBody) {
      throw new TemplatesCollabError(
        'VALIDATION_ERROR',
        '工作成果标题、摘要与正文内容均不能为空。',
        422,
      );
    }

    const executionMode: ExecutionMode =
      input.executionMode ?? 'byos_internal_self_use';
    const now = input.now ?? new Date().toISOString();
    const outcomeId = `out_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

    // Verify source ledger immutability via canonical digest before/after snapshot creation
    const ledgerRef = input.sourceLedgerSnapshot ?? {
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      sourceBotId: input.sourceBotId,
    };
    const sourceLedgerDigestBefore = computeCanonicalSha256(ledgerRef);
    const sourceResultDigestSha256 = computeCanonicalSha256({
      sourceBotId: input.sourceBotId,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      resultBody,
    });
    const contentSha256 = computeCanonicalSha256({
      version: 1,
      title,
      summary,
      resultBody,
      sourceResultDigestSha256,
    });

    const outcome = WorkOutcomeRecordSchema.parse({
      outcomeId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      ownerActorId: input.actorId,
      title,
      summary,
      status: input.status ?? 'completed',
      followUpDueAt: null,
      externalAutoSendBlocked: true,
      createdAt: now,
      updatedAt: now,
    });

    const version1 = OutcomeVersionSnapshotSchema.parse({
      version: 1,
      title,
      summary,
      resultBody,
      contentSha256,
      sourceResultDigestSha256,
      designatedByActorId: input.actorId,
      changeNote: input.changeNote?.trim() || '将通用助手结果定为工作成果 v1',
      designatedAt: now,
    });

    // Re-hash source ledger to assert zero mutation
    const sourceLedgerDigestAfter = computeCanonicalSha256(ledgerRef);
    if (sourceLedgerDigestBefore !== sourceLedgerDigestAfter) {
      throw new TemplatesCollabError(
        'SOURCE_MUTATION_FORBIDDEN',
        '检测到来源台账摘要发生变化，已中止成果定版。',
        409,
      );
    }

    const aggregate: DesignatedOutcomeAggregate = {
      outcome,
      version: 1,
      designationCategory: 'work_outcome',
      separateFromFollowUps: true,
      linkedFollowUpIds: [],
      sourceBotId: input.sourceBotId,
      sourceLedgerImmutable: true,
      sourceLedgerDigestBefore,
      sourceLedgerDigestAfter,
      executionMode,
      internalSelfUseNotice:
        executionMode === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
      versions: [version1],
      auditTrail: [
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'outcome_designated',
          executionMode,
          summary: `已将助手结果定为版本化工作成果「${title}」(v1)，未改动原始台账。`,
          now,
        }),
      ],
    };

    this.outcomes.set(outcomeId, aggregate);
    return deepClone(aggregate);
  }

  reviseOutcomeDesignation(
    input: ReviseOutcomeDesignationInput,
  ): DesignatedOutcomeAggregate {
    if (input.mutateSourceLedger === true) {
      throw new TemplatesCollabError(
        'SOURCE_MUTATION_FORBIDDEN',
        '修订工作成果仅追加新版本，严禁修改原始台账。',
        403,
      );
    }

    const existing = this.outcomes.get(input.outcomeId);
    if (
      !existing ||
      existing.outcome.tenantId !== input.tenantId ||
      existing.outcome.projectId !== input.projectId
    ) {
      throw new TemplatesCollabError(
        'OUTCOME_NOT_FOUND',
        'Resource not found',
        404,
      );
    }

    if (existing.version !== input.expectedVersion) {
      throw new TemplatesCollabError(
        'VERSION_CONFLICT',
        `工作成果版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    const changeNote = input.changeNote.trim();
    if (!changeNote) {
      throw new TemplatesCollabError(
        'VALIDATION_ERROR',
        '修订工作成果必须填写版本变更说明。',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const latest = existing.versions[existing.versions.length - 1]!;
    const nextVersion = existing.version + 1;
    const nextTitle = input.title?.trim() || existing.outcome.title;
    const nextSummary = input.summary?.trim() || existing.outcome.summary;
    const nextBody = input.resultBody?.trim() || latest.resultBody;
    const nextStatus = input.status ?? existing.outcome.status;

    if (input.sourceLedgerSnapshot) {
      const checkDigest = computeCanonicalSha256(input.sourceLedgerSnapshot);
      if (checkDigest !== existing.sourceLedgerDigestBefore) {
        throw new TemplatesCollabError(
          'SOURCE_MUTATION_FORBIDDEN',
          '来源台账摘要与定版基线不一致，拒绝覆盖。',
          409,
        );
      }
    }

    const nextSnapshot = OutcomeVersionSnapshotSchema.parse({
      version: nextVersion,
      title: nextTitle,
      summary: nextSummary,
      resultBody: nextBody,
      contentSha256: computeCanonicalSha256({
        version: nextVersion,
        title: nextTitle,
        summary: nextSummary,
        resultBody: nextBody,
        sourceResultDigestSha256: latest.sourceResultDigestSha256,
      }),
      sourceResultDigestSha256: latest.sourceResultDigestSha256,
      designatedByActorId: input.actorId,
      changeNote,
      designatedAt: now,
    });

    const updatedOutcome = WorkOutcomeRecordSchema.parse({
      ...existing.outcome,
      title: nextTitle,
      summary: nextSummary,
      status: nextStatus,
      followUpDueAt: null,
      externalAutoSendBlocked: true,
      updatedAt: now,
    });

    const updated: DesignatedOutcomeAggregate = {
      ...existing,
      outcome: updatedOutcome,
      version: nextVersion,
      versions: [...existing.versions, nextSnapshot],
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'outcome_revised',
          executionMode: existing.executionMode,
          summary: `工作成果「${nextTitle}」追加发布 v${nextVersion}，历史版本完整保留。`,
          now,
        }),
      ],
    };

    this.outcomes.set(input.outcomeId, updated);
    return deepClone(updated);
  }

  linkFollowUpSeparately(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    outcomeId: string;
    expectedVersion: number;
    followUpId: string;
    now?: string;
  }): DesignatedOutcomeAggregate {
    const existing = this.outcomes.get(input.outcomeId);
    if (
      !existing ||
      existing.outcome.tenantId !== input.tenantId ||
      existing.outcome.projectId !== input.projectId
    ) {
      throw new TemplatesCollabError(
        'OUTCOME_NOT_FOUND',
        'Resource not found',
        404,
      );
    }
    if (existing.version !== input.expectedVersion) {
      throw new TemplatesCollabError(
        'VERSION_CONFLICT',
        `工作成果版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    const followUpId = input.followUpId.trim();
    if (followUpId.length < 3) {
      throw new TemplatesCollabError(
        'VALIDATION_ERROR',
        '关联的独立待跟进编号无效。',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const linkedFollowUpIds = existing.linkedFollowUpIds.includes(followUpId)
      ? existing.linkedFollowUpIds
      : [...existing.linkedFollowUpIds, followUpId];

    const updated: DesignatedOutcomeAggregate = {
      ...existing,
      version: existing.version + 1,
      linkedFollowUpIds,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'outcome_followup_linked_separately',
          executionMode: existing.executionMode,
          summary: `仅建立独立待跟进引用 ${followUpId}，工作成果快照与原始台账保持不变。`,
          now,
        }),
      ],
    };

    this.outcomes.set(input.outcomeId, updated);
    return deepClone(updated);
  }

  getOutcome(
    tenantId: string,
    outcomeId: string,
    allowedProjectIds?: ReadonlyArray<string>,
  ): DesignatedOutcomeAggregate | null {
    const item = this.outcomes.get(outcomeId);
    if (!item || item.outcome.tenantId !== tenantId) {
      return null;
    }
    if (
      allowedProjectIds &&
      !allowedProjectIds.includes(item.outcome.projectId)
    ) {
      return null;
    }
    return deepClone(item);
  }

  listOutcomes(
    tenantId: string,
    allowedProjectIds: ReadonlyArray<string>,
  ): DesignatedOutcomeAggregate[] {
    const allowed = new Set(allowedProjectIds);
    return Array.from(this.outcomes.values())
      .filter(
        (item) =>
          item.outcome.tenantId === tenantId &&
          allowed.has(item.outcome.projectId),
      )
      .map((item) => deepClone(item));
  }

  // -------------------------------------------------------------------------
  // US-089: Scoped Habit Memory
  // -------------------------------------------------------------------------

  private validateAuthorizedBots(
    tenantId: string,
    projectId: string,
    botIds: ReadonlyArray<string>,
    botDirectory?: ReadonlyArray<BotOwnershipBinding>,
  ): string[] {
    const normalized = Array.from(
      new Set(botIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    if (normalized.length === 0) {
      throw new TemplatesCollabError(
        'HABIT_MEMORY_BOT_UNAUTHORIZED',
        '工作习惯记忆必须至少明确授权给一个助手实例，禁止全量共享。',
        422,
      );
    }
    for (const botId of normalized) {
      if (botId === '*' || botId.toLowerCase() === 'all' || botId.length < 3) {
        throw new TemplatesCollabError(
          'HABIT_MEMORY_BOT_UNAUTHORIZED',
          `禁止使用通配或无效助手标识「${botId}」授权工作习惯记忆。`,
          403,
        );
      }
      if (botDirectory) {
        const match = botDirectory.find((entry) => entry.botId === botId);
        if (
          !match ||
          match.tenantId !== tenantId ||
          match.projectId !== projectId
        ) {
          throw new TemplatesCollabError(
            'HABIT_MEMORY_BOT_UNAUTHORIZED',
            `助手「${botId}」不属于当前租户或项目范围，拒绝授予习惯记忆。`,
            403,
          );
        }
      }
    }
    return normalized;
  }

  createScopedHabitMemory(
    input: CreateScopedHabitMemoryInput,
  ): ScopedHabitMemoryRecord {
    const title = input.title.trim();
    const habitInstructions = input.habitInstructions.trim();
    const scopeId = input.scopeId.trim();

    if (!title || !habitInstructions || scopeId.length < 3) {
      throw new TemplatesCollabError(
        'VALIDATION_ERROR',
        '习惯标题、偏好说明与作用范围编号均不能为空。',
        422,
      );
    }

    if (
      input.scopeKind === 'project_only' &&
      scopeId !== input.projectId
    ) {
      throw new TemplatesCollabError(
        'HABIT_MEMORY_SCOPE_VIOLATION',
        '项目级习惯记忆的 scopeId 必须与当前 projectId 严格一致，防止跨项目越权。',
        403,
      );
    }

    const secretHits = detectSensitiveSecrets(`${title}\n${habitInstructions}`);
    if (secretHits.length > 0) {
      throw new TemplatesCollabError(
        'TEMPLATE_SECRET_OR_PRIVILEGE_LEAK',
        `工作习惯记忆严禁保存密钥、令牌或凭据（命中：${secretHits.join(', ')}）。`,
        422,
      );
    }

    const authorizedBotIds = this.validateAuthorizedBots(
      input.tenantId,
      input.projectId,
      input.authorizedBotIds,
      input.botDirectory,
    );

    const now = input.now ?? new Date().toISOString();
    const executionMode: ExecutionMode =
      input.executionMode ?? 'byos_internal_self_use';
    const memoryId = `mem_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const contentSha256 = computeCanonicalSha256({
      tenantId: input.tenantId,
      projectId: input.projectId,
      scopeKind: input.scopeKind,
      scopeId,
      title,
      habitInstructions,
    });

    const pinnedOperation = SessionForkOrCompressionSchema.parse({
      operationId: `op_mem_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: input.tenantId,
      sourceConversationId:
        input.sourceConversationId ??
        (input.scopeKind === 'conversation_only' ? scopeId : `conv_${scopeId}`),
      kind: 'scoped_memory_pin',
      resultConversationId: null,
      preservedEvidenceDigest: contentSha256,
      pinnedMemoryScope:
        input.scopeKind === 'conversation_only'
          ? 'conversation_only'
          : 'project_only',
      createdByActorId: input.ownerActorId,
      createdAt: now,
    });

    const base = ScopedHabitMemorySchema.parse({
      memoryId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      ownerActorId: input.ownerActorId,
      scopeKind: input.scopeKind,
      scopeId,
      title,
      habitInstructions,
      authorizedBotIds,
      allowCrossTenantSharing: false,
      allowCrossOpportunitySharing: false,
      status: 'active',
      version: 1,
      contentSha256,
      pinnedOperation,
      createdAt: now,
      updatedAt: now,
    });

    const record: ScopedHabitMemoryRecord = {
      ...base,
      auditTrail: [
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.ownerActorId,
          action: 'habit_memory_created',
          executionMode,
          summary: `已创建受控工作习惯「${title}」（范围：${input.scopeKind}/${scopeId}），仅授权 ${authorizedBotIds.length} 个助手读取。`,
          now,
        }),
      ],
    };

    this.habitMemories.set(memoryId, record);
    return deepClone(record);
  }

  grantHabitMemoryToBot(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    memoryId: string;
    botId: string;
    expectedVersion: number;
    botDirectory?: ReadonlyArray<BotOwnershipBinding>;
    executionMode?: ExecutionMode;
    now?: string;
  }): ScopedHabitMemoryRecord {
    const existing = this.habitMemories.get(input.memoryId);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.projectId !== input.projectId
    ) {
      throw new TemplatesCollabError(
        'HABIT_MEMORY_NOT_FOUND',
        'Resource not found',
        404,
      );
    }
    if (existing.version !== input.expectedVersion) {
      throw new TemplatesCollabError(
        'VERSION_CONFLICT',
        `习惯记忆版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    const [validatedBotId] = this.validateAuthorizedBots(
      input.tenantId,
      input.projectId,
      [input.botId],
      input.botDirectory,
    );
    const now = input.now ?? new Date().toISOString();
    const nextAuthorized = existing.authorizedBotIds.includes(validatedBotId!)
      ? existing.authorizedBotIds
      : [...existing.authorizedBotIds, validatedBotId!];

    const updated: ScopedHabitMemoryRecord = {
      ...existing,
      authorizedBotIds: nextAuthorized,
      version: existing.version + 1,
      updatedAt: now,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'habit_memory_bot_granted',
          executionMode: input.executionMode ?? 'byos_internal_self_use',
          summary: `已显式授权助手 ${validatedBotId} 读取习惯「${existing.title}」。`,
          now,
        }),
      ],
    };

    this.habitMemories.set(input.memoryId, updated);
    return deepClone(updated);
  }

  revokeHabitMemoryFromBot(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    memoryId: string;
    botId: string;
    expectedVersion: number;
    executionMode?: ExecutionMode;
    now?: string;
  }): ScopedHabitMemoryRecord {
    const existing = this.habitMemories.get(input.memoryId);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.projectId !== input.projectId
    ) {
      throw new TemplatesCollabError(
        'HABIT_MEMORY_NOT_FOUND',
        'Resource not found',
        404,
      );
    }
    if (existing.version !== input.expectedVersion) {
      throw new TemplatesCollabError(
        'VERSION_CONFLICT',
        `习惯记忆版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    const remaining = existing.authorizedBotIds.filter(
      (id) => id !== input.botId,
    );
    const now = input.now ?? new Date().toISOString();

    const updated: ScopedHabitMemoryRecord = {
      ...existing,
      authorizedBotIds: remaining,
      status: remaining.length === 0 ? 'archived' : existing.status,
      version: existing.version + 1,
      updatedAt: now,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'habit_memory_bot_revoked',
          executionMode: input.executionMode ?? 'byos_internal_self_use',
          summary: `已撤回助手 ${input.botId} 对习惯「${existing.title}」的读取授权。`,
          now,
        }),
      ],
    };

    this.habitMemories.set(input.memoryId, updated);
    return deepClone(updated);
  }

  archiveHabitMemory(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    memoryId: string;
    expectedVersion: number;
    executionMode?: ExecutionMode;
    now?: string;
  }): ScopedHabitMemoryRecord {
    const existing = this.habitMemories.get(input.memoryId);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.projectId !== input.projectId
    ) {
      throw new TemplatesCollabError(
        'HABIT_MEMORY_NOT_FOUND',
        'Resource not found',
        404,
      );
    }
    if (existing.version !== input.expectedVersion) {
      throw new TemplatesCollabError(
        'VERSION_CONFLICT',
        `习惯记忆版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }
    const now = input.now ?? new Date().toISOString();
    const updated: ScopedHabitMemoryRecord = {
      ...existing,
      status: 'archived',
      version: existing.version + 1,
      updatedAt: now,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'habit_memory_archived',
          executionMode: input.executionMode ?? 'byos_internal_self_use',
          summary: `已归档停用工作习惯「${existing.title}」。`,
          now,
        }),
      ],
    };
    this.habitMemories.set(input.memoryId, updated);
    return deepClone(updated);
  }

  /**
   * Strict scoped resolver: returns ONLY active memories matching exact tenantId,
   * projectId, authorizedBotId, AND exact opportunity/conversation scope.
   * Guarantees ZERO leakage across tenants, projects, opportunities, or unauthorized Bots.
   */
  resolveHabitMemoriesForBot(
    query: ResolveHabitMemoriesQuery,
  ): ScopedHabitMemoryRecord[] {
    const results: ScopedHabitMemoryRecord[] = [];
    for (const mem of this.habitMemories.values()) {
      if (mem.status !== 'active') continue;
      if (mem.tenantId !== query.tenantId) continue;
      if (mem.projectId !== query.projectId) continue;
      if (!mem.authorizedBotIds.includes(query.botId)) continue;

      if (mem.scopeKind === 'opportunity_only') {
        if (!query.opportunityId || mem.scopeId !== query.opportunityId) {
          continue;
        }
      } else if (mem.scopeKind === 'conversation_only') {
        if (!query.conversationId || mem.scopeId !== query.conversationId) {
          continue;
        }
      } else if (mem.scopeKind === 'project_only') {
        if (mem.scopeId !== query.projectId) {
          continue;
        }
      }

      results.push(deepClone(mem));
    }
    return results;
  }

  getHabitMemory(
    tenantId: string,
    memoryId: string,
    allowedProjectIds?: ReadonlyArray<string>,
  ): ScopedHabitMemoryRecord | null {
    const mem = this.habitMemories.get(memoryId);
    if (!mem || mem.tenantId !== tenantId) {
      return null;
    }
    if (allowedProjectIds && !allowedProjectIds.includes(mem.projectId)) {
      return null;
    }
    return deepClone(mem);
  }

  listHabitMemories(
    tenantId: string,
    allowedProjectIds: ReadonlyArray<string>,
  ): ScopedHabitMemoryRecord[] {
    const allowed = new Set(allowedProjectIds);
    return Array.from(this.habitMemories.values())
      .filter(
        (mem) => mem.tenantId === tenantId && allowed.has(mem.projectId),
      )
      .map((mem) => deepClone(mem));
  }

  // -------------------------------------------------------------------------
  // US-112: Reusable Collaboration Workflow Templates
  // -------------------------------------------------------------------------

  saveCollaborationTemplate(
    input: SaveCollaborationTemplateInput,
  ): CollaborationWorkflowTemplate {
    if (
      input.retainPermissions === true ||
      input.retainHistory === true ||
      input.retainSecrets === true
    ) {
      throw new TemplatesCollabError(
        'TEMPLATE_SECRET_OR_PRIVILEGE_LEAK',
        '协作顺序模板严禁保留运行时权限、会话历史或任何密钥凭据。',
        403,
      );
    }

    if (input.autoStartOnSave === true) {
      throw new TemplatesCollabError(
        'VALIDATION_ERROR',
        '协作顺序模板仅支持保存供下次手动启动，严禁保存时自动启动执行。',
        422,
      );
    }

    const name = input.name.trim();
    const description = input.description.trim();
    if (!name || !description || !Array.isArray(input.steps) || input.steps.length === 0) {
      throw new TemplatesCollabError(
        'VALIDATION_ERROR',
        '协作模板名称、说明及至少一个步骤不能为空。',
        422,
      );
    }

    let inlineSecretsStripped = 0;
    const sanitizedName = stripInlineSecrets(name);
    inlineSecretsStripped += sanitizedName.strippedCount;
    const sanitizedDesc = stripInlineSecrets(description);
    inlineSecretsStripped += sanitizedDesc.strippedCount;

    const sanitizedSteps: CollabTemplateStep[] = input.steps.map((step, idx) => {
      const cleanTitle = stripInlineSecrets(step.title.trim());
      const cleanRole = stripInlineSecrets(step.roleLabel.trim());
      const cleanInstr = stripInlineSecrets(step.instructionTemplate.trim());
      const cleanFormat = stripInlineSecrets(step.expectedOutputFormat.trim());
      inlineSecretsStripped +=
        cleanTitle.strippedCount +
        cleanRole.strippedCount +
        cleanInstr.strippedCount +
        cleanFormat.strippedCount;

      return CollabTemplateStepSchema.parse({
        stepOrder: idx + 1,
        stepKey: step.stepKey.trim(),
        title: cleanTitle.sanitized,
        roleLabel: cleanRole.sanitized,
        instructionTemplate: cleanInstr.sanitized,
        expectedOutputFormat: cleanFormat.sanitized,
        requiresHumanGate: step.requiresHumanGate ?? true,
      });
    });

    const strippedPermissionsCount = input.sourceGrantIds?.length ?? 0;
    const strippedHistoryCount =
      (input.sourceHistoryTurnIds?.length ?? 0) +
      (input.sourceTranscriptExcerpt && input.sourceTranscriptExcerpt.trim().length > 0
        ? 1
        : 0);
    const strippedSecretsCount =
      (input.sourceCredentialRefs?.length ?? 0) + inlineSecretsStripped;

    const sanitizationReport = CollabTemplateSanitizationReportSchema.parse({
      stripPermissions: true,
      stripConversationHistory: true,
      stripSecretsAndCredentials: true,
      strippedPermissionsCount,
      strippedHistoryCount,
      strippedSecretsCount,
      retainedGrantIds: [],
      retainedHistoryTurnIds: [],
      retainedCredentialRefs: [],
    });

    const now = input.now ?? new Date().toISOString();
    const executionMode: ExecutionMode =
      input.executionMode ?? 'byos_internal_self_use';
    const templateId = `ctpl_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const templateSha256 = computeCanonicalSha256({
      name: sanitizedName.sanitized,
      description: sanitizedDesc.sanitized,
      steps: sanitizedSteps,
    });

    const contractOperation = SessionForkOrCompressionSchema.parse({
      operationId: `op_ctpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: input.tenantId,
      sourceConversationId: input.sourceConversationId ?? `conv_${templateId}`,
      kind: 'collab_template',
      resultConversationId: null,
      preservedEvidenceDigest: templateSha256,
      templateName: sanitizedName.sanitized,
      createdByActorId: input.actorId,
      createdAt: now,
    });

    const template: CollaborationWorkflowTemplate = {
      templateId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      createdByActorId: input.actorId,
      name: sanitizedName.sanitized,
      description: sanitizedDesc.sanitized,
      steps: sanitizedSteps,
      version: 1,
      templateSha256,
      autoStartAllowed: false,
      requiresExplicitUserStart: true,
      sanitizationReport,
      contractOperation,
      createdAt: now,
      updatedAt: now,
      auditTrail: [
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'collab_template_saved',
          executionMode,
          summary: `已保存协作顺序模板「${sanitizedName.sanitized}」（共 ${sanitizedSteps.length} 步），已剥离 ${strippedPermissionsCount} 项权限、${strippedHistoryCount} 条历史与 ${strippedSecretsCount} 项敏感凭据，仅手动启动。`,
          now,
        }),
      ],
    };

    this.collabTemplates.set(templateId, template);
    return deepClone(template);
  }

  updateCollaborationTemplate(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    templateId: string;
    expectedVersion: number;
    name?: string;
    description?: string;
    steps?: SaveCollaborationTemplateInput['steps'];
    executionMode?: ExecutionMode;
    now?: string;
  }): CollaborationWorkflowTemplate {
    const existing = this.collabTemplates.get(input.templateId);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.projectId !== input.projectId
    ) {
      throw new TemplatesCollabError(
        'TEMPLATE_NOT_FOUND',
        'Resource not found',
        404,
      );
    }
    if (existing.version !== input.expectedVersion) {
      throw new TemplatesCollabError(
        'VERSION_CONFLICT',
        `协作模板版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    let extraSecretsStripped = 0;
    const nextNameRes = stripInlineSecrets(
      input.name?.trim() || existing.name,
    );
    const nextDescRes = stripInlineSecrets(
      input.description?.trim() || existing.description,
    );
    extraSecretsStripped += nextNameRes.strippedCount + nextDescRes.strippedCount;

    const nextSteps: CollabTemplateStep[] = input.steps
      ? input.steps.map((step, idx) => {
          const t = stripInlineSecrets(step.title.trim());
          const r = stripInlineSecrets(step.roleLabel.trim());
          const ins = stripInlineSecrets(step.instructionTemplate.trim());
          const fmt = stripInlineSecrets(step.expectedOutputFormat.trim());
          extraSecretsStripped +=
            t.strippedCount + r.strippedCount + ins.strippedCount + fmt.strippedCount;
          return CollabTemplateStepSchema.parse({
            stepOrder: idx + 1,
            stepKey: step.stepKey.trim(),
            title: t.sanitized,
            roleLabel: r.sanitized,
            instructionTemplate: ins.sanitized,
            expectedOutputFormat: fmt.sanitized,
            requiresHumanGate: step.requiresHumanGate ?? true,
          });
        })
      : existing.steps;

    const now = input.now ?? new Date().toISOString();
    const nextVersion = existing.version + 1;
    const nextSha = computeCanonicalSha256({
      name: nextNameRes.sanitized,
      description: nextDescRes.sanitized,
      steps: nextSteps,
    });

    const updated: CollaborationWorkflowTemplate = {
      ...existing,
      name: nextNameRes.sanitized,
      description: nextDescRes.sanitized,
      steps: nextSteps,
      version: nextVersion,
      templateSha256: nextSha,
      sanitizationReport: {
        ...existing.sanitizationReport,
        strippedSecretsCount:
          existing.sanitizationReport.strippedSecretsCount + extraSecretsStripped,
      },
      updatedAt: now,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'collab_template_updated',
          executionMode: input.executionMode ?? 'byos_internal_self_use',
          summary: `协作顺序模板「${nextNameRes.sanitized}」更新至 v${nextVersion}。`,
          now,
        }),
      ],
    };

    this.collabTemplates.set(input.templateId, updated);
    return deepClone(updated);
  }

  prepareManualLaunchFromTemplate(input: {
    tenantId: string;
    projectId: string;
    actorId: string;
    templateId: string;
    expectedVersion: number;
    executionMode?: ExecutionMode;
    now?: string;
  }): ManualLaunchPlanFromTemplate {
    const existing = this.collabTemplates.get(input.templateId);
    if (
      !existing ||
      existing.tenantId !== input.tenantId ||
      existing.projectId !== input.projectId
    ) {
      throw new TemplatesCollabError(
        'TEMPLATE_NOT_FOUND',
        'Resource not found',
        404,
      );
    }
    if (existing.version !== input.expectedVersion) {
      throw new TemplatesCollabError(
        'VERSION_CONFLICT',
        `协作模板版本不匹配：期望 v${existing.version}，收到 v${input.expectedVersion}`,
        412,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const updated: CollaborationWorkflowTemplate = {
      ...existing,
      auditTrail: [
        ...existing.auditTrail,
        this.makeAudit({
          tenantId: input.tenantId,
          projectId: input.projectId,
          actorId: input.actorId,
          action: 'collab_template_manual_launch_prepared',
          executionMode: input.executionMode ?? 'byos_internal_self_use',
          summary: `已由本人基于模板「${existing.name}」v${existing.version} 准备手动启动清单（零继承权限与历史）。`,
          now,
        }),
      ],
    };
    this.collabTemplates.set(input.templateId, updated);

    return {
      launchPlanId: `lplan_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      templateId: existing.templateId,
      templateVersion: existing.version,
      tenantId: existing.tenantId,
      projectId: existing.projectId,
      requestedByActorId: input.actorId,
      autoStarted: false,
      requiresExplicitConfirm: true,
      inheritedGrantIds: [],
      inheritedHistoryTurnIds: [],
      inheritedCredentialRefs: [],
      steps: deepClone(existing.steps),
      preparedAt: now,
    };
  }

  getCollaborationTemplate(
    tenantId: string,
    templateId: string,
    allowedProjectIds?: ReadonlyArray<string>,
  ): CollaborationWorkflowTemplate | null {
    const tpl = this.collabTemplates.get(templateId);
    if (!tpl || tpl.tenantId !== tenantId) {
      return null;
    }
    if (allowedProjectIds && !allowedProjectIds.includes(tpl.projectId)) {
      return null;
    }
    return deepClone(tpl);
  }

  listCollaborationTemplates(
    tenantId: string,
    allowedProjectIds: ReadonlyArray<string>,
  ): CollaborationWorkflowTemplate[] {
    const allowed = new Set(allowedProjectIds);
    return Array.from(this.collabTemplates.values())
      .filter(
        (tpl) => tpl.tenantId === tenantId && allowed.has(tpl.projectId),
      )
      .map((tpl) => deepClone(tpl));
  }
}

// ---------------------------------------------------------------------------
// Seeded Singleton (Synthetic SME Demo Data)
// ---------------------------------------------------------------------------

function createSeededTemplatesCollabService(): TemplatesCollabService {
  const service = new TemplatesCollabService();
  const seededAt = '2026-12-27T10:00:00.000Z';

  service.designateBotResultAsOutcome({
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    actorId: 'approver_a',
    sourceBotId: 'bot_synth_minutes_a',
    sourceKind: 'conversation',
    sourceId: 'conv_synth_weekly_01',
    title: '项目甲周度评审纪要定版',
    summary: '已整理本周 3 项交付里程碑与签认状态，作为正式工作成果归档。',
    resultBody:
      '一、核心进展：完成报价核对与一页纸初稿。\n二、待确认项：法务条款由负责人单独发起待跟进。\n三、归档边界：原始商机台账未做任何变更。',
    status: 'completed',
    executionMode: 'byos_internal_self_use',
    changeNote: '初次将纪要助手结果定为工作成果 v1',
    now: seededAt,
  });

  service.createScopedHabitMemory({
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    ownerActorId: 'approver_a',
    scopeKind: 'project_only',
    scopeId: 'proj_synth_pilot_a',
    title: '项目甲汇报结构偏好',
    habitInstructions:
      '先给三行结论摘要，再按「事项 / 负责人 / 截止日」列明清单；金额统一用人民币万元并标注含税口径。',
    authorizedBotIds: ['bot_synth_minutes_a'],
    executionMode: 'byos_internal_self_use',
    now: seededAt,
  });

  service.saveCollaborationTemplate({
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    actorId: 'approver_a',
    name: '报价核对与对外一页纸标准顺序',
    description:
      '先由查证助手核对报价冲突与缺口，再人工确认摘要范围，最后生成对外单页草稿。',
    steps: [
      {
        stepKey: 'verify_quote',
        title: '核对报价与证据缺口',
        roleLabel: '商机查证助手',
        instructionTemplate: '仅基于授权证据比对最新报价版本并列出缺失签字项。',
        expectedOutputFormat: '冲突清单与待补证据表',
        requiresHumanGate: true,
      },
      {
        stepKey: 'draft_onepager',
        title: '生成对外品牌单页草稿',
        roleLabel: '市场内容助手',
        instructionTemplate: '仅引用已签认摘要生成一页纸方案草稿，不外发。',
        expectedOutputFormat: '标题、核心价值、交付边界与案例摘要',
        requiresHumanGate: true,
      },
    ],
    sourceGrantIds: ['grt_synth_opp03_a_001'],
    sourceHistoryTurnIds: ['turn_synth_001', 'turn_synth_002'],
    sourceCredentialRefs: ['cred_synth_internal_001'],
    executionMode: 'byos_internal_self_use',
    now: seededAt,
  });

  return service;
}

const GLOBAL_TEMPLATES_COLLAB_KEY = Symbol.for(
  'opcorbit.harness.templatesCollabService.w3s2',
);

function getGlobalTemplatesStore(): Record<
  symbol,
  TemplatesCollabService | undefined
> {
  return globalThis as unknown as Record<
    symbol,
    TemplatesCollabService | undefined
  >;
}

export function getTemplatesCollabService(): TemplatesCollabService {
  const store = getGlobalTemplatesStore();
  if (!store[GLOBAL_TEMPLATES_COLLAB_KEY]) {
    store[GLOBAL_TEMPLATES_COLLAB_KEY] = createSeededTemplatesCollabService();
  }
  return store[GLOBAL_TEMPLATES_COLLAB_KEY]!;
}

export function resetTemplatesCollabService(
  customService?: TemplatesCollabService,
): TemplatesCollabService {
  const store = getGlobalTemplatesStore();
  const next = customService ?? createSeededTemplatesCollabService();
  store[GLOBAL_TEMPLATES_COLLAB_KEY] = next;
  return next;
}
