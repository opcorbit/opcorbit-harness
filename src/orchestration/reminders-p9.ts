import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  KnowledgeCandidateSchema,
  ReminderDeliveryAuditSchema,
  type KnowledgeCandidate,
  type ReminderDeliveryAudit,
} from '@contracts/extended-w3';

export type ReminderDeliveryStage = ReminderDeliveryAudit['currentStage'];

/**
 * Wave 3 · Slot 1 (`O`) — Reminders & 5-Stage Delivery Audit (`P9`),
 * Mobile Single-Answer Cross-Branch Resolution (`P4`), and Decision Counter-Examples (`P4`).
 *
 * Covers:
 * - US-081: One-shot & periodic review reminders (saved -> due_triggered -> output_generated -> viewed,
 *           internal inbox first, disableable, inspectable failure reasons, zero silent fallback when push denied).
 * - US-159: Explicit 5-stage delivery audit (`generated -> dispatched -> delivered -> read -> handled`),
 *           per-channel audit, missing delivery evidence marked `unknown`, final-delivery re-verification
 *           of authorization + eventVersion + signoff, handled items emit 0 new reminders,
 *           late device receipts NEVER resurrect closed/handled items.
 * - US-097: Mobile single-answer resolving shared cross-branch question (recipient-scoped preview listing
 *           every item, resolves ONLY matching waiting items with individual per-branch receipts,
 *           leaves unmatched items and independent-approval items waiting, blocks expired/stale grants).
 * - US-118: Pre-decision counter-examples in read-only candidate zone (evidence, assumptions, counter-examples,
 *           minimum validation action per option, deterministic weight-change re-ranking with explanation,
 *           explicit defer with revisit conditions, zero source write or external task execution).
 */

export class RemindersP9Error extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'RemindersP9Error';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

const zonedTimestamp = z.iso.datetime({ offset: true });

function assertIsoTimestamp(value: string, fieldName: string): void {
  if (!zonedTimestamp.safeParse(value).success || !Number.isFinite(Date.parse(value))) {
    throw new RemindersP9Error(
      'INVALID_TIMESTAMP',
      `${fieldName} must be a valid ISO-8601 timestamp`,
      422,
    );
  }
}

function auditTimestamp(value: string): string {
  assertIsoTimestamp(value, 'now');
  return value.endsWith('Z') ? value : new Date(value).toISOString();
}

const STAGE_ORDER: readonly ReminderDeliveryStage[] = [
  'generated',
  'dispatched',
  'delivered',
  'read',
  'handled',
] as const;

export type ReminderScheduleKind = 'one_shot' | 'periodic_review';
export type ReminderChannelKind = 'internal_inbox' | 'mac_push' | 'ios_push';
export type PushPermissionState = 'granted' | 'denied' | 'not_configured';
export type DeliveryEvidenceStatus = 'unknown' | 'verified' | 'blocked';

export interface ReminderChannelAudit {
  channel: ReminderChannelKind;
  stage: ReminderDeliveryStage;
  deliveryEvidenceStatus: DeliveryEvidenceStatus;
  deviceReceiptId: string | null;
  lastUpdatedAt: string;
  blockReason: string | null;
  silentFallbackUsed: false;
}

export interface ReminderFailureRecord {
  failureId: string;
  channel: ReminderChannelKind;
  code: string;
  reason: string;
  occurredAt: string;
  silentFallbackUsed: false;
}

export interface LateDeviceReceiptAudit {
  receiptId: string;
  channel: ReminderChannelKind;
  reportedStage: 'delivered' | 'read';
  receivedAt: string;
  ignoredReason: 'ALREADY_HANDLED_NO_RESURRECTION';
  resurrected: false;
}

export interface ReminderMilestoneState {
  savedAt: string;
  dueTriggeredAt: string | null;
  outputGeneratedAt: string | null;
  viewedAt: string | null;
}

export interface ManagedReminderRecord {
  reminderId: string;
  tenantId: string;
  projectId: string;
  recipientActorId: string;
  title: string;
  body: string;
  scheduleKind: ReminderScheduleKind;
  cronOrRule: string | null;
  dueAt: string;
  version: number;
  eventVersion: number;
  disabled: boolean;
  disabledReason: string | null;
  itemClosed: boolean;
  internalInboxFirst: true;
  internalInboxRef: string;
  internalInboxRecoverable: true;
  manualPathVerified: boolean;
  pushChannelRequested: boolean;
  pushPermission: PushPermissionState;
  quietHoursBypassRequested: boolean;
  quietHoursBypassApproved: boolean;
  silentFallbackUsed: false;
  emittedCount: number;
  suppressedEmissionsCount: number;
  milestones: ReminderMilestoneState;
  audit: ReminderDeliveryAudit;
  channels: Record<ReminderChannelKind, ReminderChannelAudit>;
  failureReasons: ReminderFailureRecord[];
  lateReceiptsAudit: LateDeviceReceiptAudit[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateReminderInput {
  reminderId?: string;
  tenantId: string;
  projectId: string;
  recipientActorId: string;
  title: string;
  body: string;
  scheduleKind: ReminderScheduleKind;
  cronOrRule?: string | null;
  dueAt: string;
  manualPathVerified?: boolean;
  pushChannelRequested?: boolean;
  pushPermission?: PushPermissionState;
  quietHoursBypassRequested?: boolean;
  quietHoursBypassApproved?: boolean;
  now?: string;
}

export interface TriggerDueReminderInput {
  reminderId: string;
  tenantId: string;
  expectedEventVersion: number;
  recipientAuthorized: boolean;
  enforceDueWindow?: boolean;
  occurrenceKey?: string;
  pushChannelRequested?: boolean;
  pushPermission?: PushPermissionState;
  quietHoursBypassRequested?: boolean;
  quietHoursBypassApproved?: boolean;
  targetPushChannel?: 'mac_push' | 'ios_push';
  outputSummary?: string;
  now?: string;
}

export interface TriggerDueReminderResult {
  reminder: ManagedReminderRecord;
  emitted: boolean;
  emittedCountDelta: 0 | 1;
  suppressedReason: string | null;
  pushBlocked: boolean;
  silentFallbackUsed: false;
  tenantVersion: number;
}

export interface AdvanceReminderStageInput {
  reminderId: string;
  tenantId: string;
  actorId: string;
  nextStage: Exclude<ReminderDeliveryStage, 'generated'>;
  channel: ReminderChannelKind;
  expectedEventVersion: number;
  recipientAuthorized: boolean;
  deviceReceiptId?: string | null;
  now?: string;
}

export interface RecordLateDeviceReceiptInput {
  reminderId: string;
  tenantId: string;
  channel: ReminderChannelKind;
  receiptId: string;
  reportedStage: 'delivered' | 'read';
  now?: string;
}

export interface LateDeviceReceiptResult {
  reminder: ManagedReminderRecord;
  resurrected: false;
  lateReceiptIgnored: true;
  tenantVersion: number;
}

// ---------------------------------------------------------------------------
// US-097: Mobile Single-Answer Resolving Shared Cross-Branch Question
// ---------------------------------------------------------------------------

export interface WaitingBranchQuestionInput {
  waitingItemId: string;
  tenantId: string;
  projectId: string;
  workItemId: string;
  branchId: string;
  recipientActorId: string;
  sharedQuestionKey: string;
  questionPrompt: string;
  requiresIndependentApproval: boolean;
  grantApprovalEpoch: number;
  currentApprovalEpoch: number;
  grantExpiresAt: string;
}

export interface ManagedWaitingBranchQuestion
  extends WaitingBranchQuestionInput {
  status: 'waiting' | 'resolved';
  resolvedAt: string | null;
  resolvedByActorId: string | null;
  answerText: string | null;
  receiptId: string | null;
  answerDigestSha256: string | null;
}

export type SharedAnswerPreviewDisposition =
  | 'will_resolve'
  | 'skipped_unmatched_question'
  | 'blocked_independent_approval_required'
  | 'blocked_expired_or_stale_grant';

export interface SharedAnswerPreviewItem {
  waitingItemId: string;
  workItemId: string;
  branchId: string;
  recipientActorId: string;
  sharedQuestionKey: string;
  requiresIndependentApproval: boolean;
  disposition: SharedAnswerPreviewDisposition;
  reason: string;
}

export interface MobileSingleAnswerPreview {
  sharedQuestionKey: string;
  actorId: string;
  previewedAt: string;
  recipientsListed: string[];
  items: SharedAnswerPreviewItem[];
  willResolveCount: number;
  stillWaitingCount: number;
}

export interface MobileBranchAnswerReceipt {
  receiptId: string;
  waitingItemId: string;
  workItemId: string;
  branchId: string;
  recipientActorId: string;
  sharedQuestionKey: string;
  answerDigestSha256: string;
  answeredByActorId: string;
  answeredAt: string;
}

export interface CommitMobileSingleAnswerInput {
  tenantId: string;
  actorId: string;
  allowedProjectIds: readonly string[];
  sharedQuestionKey: string;
  answerText: string;
  targetWaitingItemIds?: string[];
  now?: string;
}

export interface CommitMobileSingleAnswerResult {
  sharedQuestionKey: string;
  singleExecutionAuthority: true;
  resolvedWaitingItemIds: string[];
  stillWaitingItemIds: string[];
  blockedIndependentApprovalIds: string[];
  blockedExpiredOrStaleGrantIds: string[];
  receipts: MobileBranchAnswerReceipt[];
  tenantVersion: number;
}

// ---------------------------------------------------------------------------
// US-118: Pre-Decision Counter-Examples (Candidate Zone Read-Only)
// ---------------------------------------------------------------------------

export interface DecisionCounterExample {
  counterExampleId: string;
  raisedByRole: string;
  claimChallenged: string;
  counterEvidence: string;
  severity: 'high' | 'medium' | 'low';
}

export interface DecisionOptionInput {
  optionId: string;
  title: string;
  evidence: string[];
  assumptions: string[];
  counterExamples: DecisionCounterExample[];
  minimumValidationAction: string;
  criteriaScores: Record<string, number>;
}

export interface RankedDecisionOption extends DecisionOptionInput {
  weightedScore: number;
  rank: number;
}

export interface RankingChangeExplanation {
  optionId: string;
  previousRank: number;
  newRank: number;
  previousScore: number;
  newScore: number;
  deltaScore: number;
  explanation: string;
}

export interface DecisionAnalysisRecord {
  analysisId: string;
  tenantId: string;
  projectId: string;
  title: string;
  version: number;
  status: 'comparing' | 'deferred' | 'decided';
  zone: 'candidate_only';
  sourceWriteAllowed: false;
  autoEnableAllowed: false;
  externalTasksEnabled: false;
  weights: Record<string, number>;
  rankedOptions: RankedDecisionOption[];
  lastRankingChanges: RankingChangeExplanation[];
  revisitCondition: string | null;
  revisitDueAt: string | null;
  deferredByActorId: string | null;
  deferredAt: string | null;
  candidateRecord: KnowledgeCandidate;
  createdByActorId: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDecisionAnalysisInput {
  analysisId?: string;
  tenantId: string;
  projectId: string;
  title: string;
  createdByActorId: string;
  weights: Record<string, number>;
  options: DecisionOptionInput[];
  now?: string;
}

export interface ReweightDecisionInput {
  analysisId: string;
  tenantId: string;
  actorId: string;
  newWeights: Record<string, number>;
  now?: string;
}

export interface DeferDecisionInput {
  analysisId: string;
  tenantId: string;
  actorId: string;
  revisitCondition: string;
  revisitDueAt: string;
  now?: string;
}

function scoreAndRankOptions(
  options: DecisionOptionInput[],
  weights: Record<string, number>,
): RankedDecisionOption[] {
  const weightEntries = Object.entries(weights);
  const totalWeight = weightEntries.reduce((sum, [, w]) => sum + w, 0);
  if (weightEntries.length === 0 || totalWeight <= 0) {
    throw new RemindersP9Error(
      'INVALID_DECISION_WEIGHTS',
      'Decision weights must contain at least one positive weight',
      422,
    );
  }
  for (const [key, w] of weightEntries) {
    if (!Number.isFinite(w) || w < 0) {
      throw new RemindersP9Error(
        'INVALID_DECISION_WEIGHTS',
        `Weight for criterion "${key}" must be a non-negative finite number`,
        422,
      );
    }
  }

  const scored = options.map((opt) => {
    let weightedSum = 0;
    for (const [criterion, w] of weightEntries) {
      const rawScore = opt.criteriaScores[criterion];
      if (rawScore === undefined || !Number.isFinite(rawScore)) {
        throw new RemindersP9Error(
          'MISSING_CRITERION_SCORE',
          `Option "${opt.optionId}" is missing finite score for criterion "${criterion}"`,
          422,
        );
      }
      weightedSum += (rawScore * w) / totalWeight;
    }
    return {
      ...opt,
      evidence: [...opt.evidence],
      assumptions: [...opt.assumptions],
      counterExamples: opt.counterExamples.map((c) => ({ ...c })),
      criteriaScores: { ...opt.criteriaScores },
      weightedScore: Math.round(weightedSum * 100) / 100,
      rank: 0,
    };
  });

  scored.sort((a, b) => {
    if (b.weightedScore !== a.weightedScore) {
      return b.weightedScore - a.weightedScore;
    }
    return a.optionId.localeCompare(b.optionId);
  });

  scored.forEach((opt, idx) => {
    opt.rank = idx + 1;
  });

  return scored;
}

export class RemindersP9Service {
  private readonly reminders = new Map<string, ManagedReminderRecord>();
  private readonly emittedPeriodicOccurrences = new Map<string, Set<string>>();
  private readonly waitingQuestions = new Map<
    string,
    ManagedWaitingBranchQuestion
  >();
  private readonly decisionAnalyses = new Map<string, DecisionAnalysisRecord>();
  private readonly tenantVersions = new Map<string, number>();

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  /**
   * US-081 + US-159: Create a one-shot or periodic review reminder.
   * Starts at stage `generated` in `ReminderDeliveryAuditSchema` and lands in internal inbox first.
   */
  createReminder(
    input: CreateReminderInput,
  ): { reminder: ManagedReminderRecord; tenantVersion: number } {
    assertIsoTimestamp(input.dueAt, 'dueAt');
    const now = auditTimestamp(input.now ?? new Date().toISOString());

    if (
      input.scheduleKind === 'periodic_review' &&
      (!input.cronOrRule || input.cronOrRule.trim().length === 0)
    ) {
      throw new RemindersP9Error(
        'MISSING_PERIODIC_RULE',
        'Periodic review reminder requires an explicit cronOrRule',
        422,
      );
    }

    const reminderId =
      input.reminderId ?? `rem_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    if (this.reminders.has(reminderId)) {
      throw new RemindersP9Error(
        'DUPLICATE_REMINDER_ID',
        `Reminder "${reminderId}" already exists`,
        409,
      );
    }

    const audit = ReminderDeliveryAuditSchema.parse({
      reminderId,
      tenantId: input.tenantId,
      recipientActorId: input.recipientActorId,
      currentStage: 'generated',
      stageHistory: [{ stage: 'generated', at: now }],
    });

    const pushPermission = input.pushPermission ?? 'not_configured';
    const pushRequested = input.pushChannelRequested ?? false;
    const quietRequested = input.quietHoursBypassRequested ?? false;
    const quietApproved = input.quietHoursBypassApproved ?? false;

    const channels: Record<ReminderChannelKind, ReminderChannelAudit> = {
      internal_inbox: {
        channel: 'internal_inbox',
        stage: 'generated',
        deliveryEvidenceStatus: 'verified',
        deviceReceiptId: `inb_gen_${reminderId}`,
        lastUpdatedAt: now,
        blockReason: null,
        silentFallbackUsed: false,
      },
      mac_push: {
        channel: 'mac_push',
        stage: 'generated',
        deliveryEvidenceStatus:
          pushRequested && pushPermission === 'denied' ? 'blocked' : 'unknown',
        deviceReceiptId: null,
        lastUpdatedAt: now,
        blockReason:
          pushRequested && pushPermission === 'denied'
            ? 'PUSH_PERMISSION_DENIED'
            : null,
        silentFallbackUsed: false,
      },
      ios_push: {
        channel: 'ios_push',
        stage: 'generated',
        deliveryEvidenceStatus:
          pushRequested && pushPermission === 'denied' ? 'blocked' : 'unknown',
        deviceReceiptId: null,
        lastUpdatedAt: now,
        blockReason:
          pushRequested && pushPermission === 'denied'
            ? 'PUSH_PERMISSION_DENIED'
            : null,
        silentFallbackUsed: false,
      },
    };

    const failureReasons: ReminderFailureRecord[] = [];
    if (pushRequested && pushPermission === 'denied') {
      failureReasons.push({
        failureId: `fail_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        channel: 'ios_push',
        code: 'PUSH_PERMISSION_DENIED',
        reason:
          'Device push permission denied; zero silent fallback performed (recoverable via internal inbox)',
        occurredAt: now,
        silentFallbackUsed: false,
      });
    }
    if (quietRequested && !quietApproved) {
      failureReasons.push({
        failureId: `fail_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        channel: 'ios_push',
        code: 'QUIET_HOURS_BYPASS_UNAPPROVED',
        reason:
          'Bypassing quiet hours requires separate approval; zero silent fallback performed',
        occurredAt: now,
        silentFallbackUsed: false,
      });
    }

    const reminder: ManagedReminderRecord = {
      reminderId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      recipientActorId: input.recipientActorId,
      title: input.title,
      body: input.body,
      scheduleKind: input.scheduleKind,
      cronOrRule: input.cronOrRule ?? null,
      dueAt: input.dueAt,
      version: 1,
      eventVersion: 1,
      disabled: false,
      disabledReason: null,
      itemClosed: false,
      internalInboxFirst: true,
      internalInboxRef: `inbox://reminders/${reminderId}`,
      internalInboxRecoverable: true,
      manualPathVerified: input.manualPathVerified ?? true,
      pushChannelRequested: pushRequested,
      pushPermission,
      quietHoursBypassRequested: quietRequested,
      quietHoursBypassApproved: quietApproved,
      silentFallbackUsed: false,
      emittedCount: 0,
      suppressedEmissionsCount: 0,
      milestones: {
        savedAt: now,
        dueTriggeredAt: null,
        outputGeneratedAt: null,
        viewedAt: null,
      },
      audit,
      channels,
      failureReasons,
      lateReceiptsAudit: [],
      createdAt: now,
      updatedAt: now,
    };

    this.reminders.set(reminderId, reminder);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { reminder: structuredClone(reminder), tenantVersion };
  }

  /**
   * US-081 + US-159: Trigger due reminder execution & dispatch.
   * - Re-verifies recipient authorization and eventVersion.
   * - Schedulers can opt into the due window and supply a stable key for each periodic occurrence.
   * - If already handled/closed or disabled -> emits 0 new reminders (`emittedCountDelta: 0`).
   * - If push denied or quiet-hours bypass unapproved -> records explicit failure with ZERO silent fallback,
   *   never falsely marks push delivered, and keeps internal inbox delivery explicit & recoverable.
   */
  triggerDueReminder(input: TriggerDueReminderInput): TriggerDueReminderResult {
    const reminder = this.reminders.get(input.reminderId);
    if (!reminder || reminder.tenantId !== input.tenantId) {
      throw new RemindersP9Error(
        'REMINDER_NOT_FOUND',
        `Reminder "${input.reminderId}" not found`,
        404,
      );
    }

    const now = auditTimestamp(input.now ?? new Date().toISOString());

    if (!input.recipientAuthorized) {
      throw new RemindersP9Error(
        'RECIPIENT_AUTH_REVOKED',
        'Final reminder delivery blocked: recipient authorization re-verification failed',
        403,
      );
    }

    if (input.expectedEventVersion !== reminder.eventVersion) {
      throw new RemindersP9Error(
        'STALE_EVENT_VERSION',
        `Final reminder delivery blocked: stale eventVersion (expected ${reminder.eventVersion}, got ${input.expectedEventVersion})`,
        409,
      );
    }

    // US-159 invariant: handled/closed items emit ZERO new reminders!
    if (reminder.itemClosed || reminder.audit.currentStage === 'handled') {
      reminder.suppressedEmissionsCount += 1;
      reminder.updatedAt = now;
      return {
        reminder: structuredClone(reminder),
        emitted: false,
        emittedCountDelta: 0,
        suppressedReason: 'ALREADY_HANDLED_ZERO_EMISSION',
        pushBlocked: false,
        silentFallbackUsed: false,
        tenantVersion: this.getTenantVersion(input.tenantId),
      };
    }

    if (reminder.disabled) {
      reminder.suppressedEmissionsCount += 1;
      reminder.updatedAt = now;
      return {
        reminder: structuredClone(reminder),
        emitted: false,
        emittedCountDelta: 0,
        suppressedReason: 'REMINDER_DISABLED',
        pushBlocked: false,
        silentFallbackUsed: false,
        tenantVersion: this.getTenantVersion(input.tenantId),
      };
    }

    const occurrenceKey = reminder.scheduleKind === 'periodic_review' ? input.occurrenceKey : undefined;
    const emittedOccurrences = this.emittedPeriodicOccurrences.get(reminder.reminderId);
    const alreadyTriggered = reminder.scheduleKind === 'one_shot'
      ? reminder.milestones.dueTriggeredAt !== null
      : occurrenceKey !== undefined && emittedOccurrences?.has(occurrenceKey);
    const beforeDue = input.enforceDueWindow === true && Date.parse(now) < Date.parse(reminder.dueAt);
    if (alreadyTriggered || beforeDue) {
      return {
        reminder: structuredClone(reminder),
        emitted: false,
        emittedCountDelta: 0,
        suppressedReason: alreadyTriggered ? 'REMINDER_ALREADY_TRIGGERED' : 'REMINDER_NOT_DUE',
        pushBlocked: false,
        silentFallbackUsed: false,
        tenantVersion: this.getTenantVersion(input.tenantId),
      };
    }

    const pushRequested =
      input.pushChannelRequested ?? reminder.pushChannelRequested;
    const pushPermission = input.pushPermission ?? reminder.pushPermission;
    const quietRequested =
      input.quietHoursBypassRequested ?? reminder.quietHoursBypassRequested;
    const quietApproved =
      input.quietHoursBypassApproved ?? reminder.quietHoursBypassApproved;
    const pushChannel: 'mac_push' | 'ios_push' =
      input.targetPushChannel ?? 'ios_push';

    reminder.pushChannelRequested = pushRequested;
    reminder.pushPermission = pushPermission;
    reminder.quietHoursBypassRequested = quietRequested;
    reminder.quietHoursBypassApproved = quietApproved;

    reminder.milestones.dueTriggeredAt ??= now;
    reminder.milestones.outputGeneratedAt = now;

    // Internal inbox always receives the dispatched output first (explicit, never silent fallback)
    reminder.channels.internal_inbox = {
      channel: 'internal_inbox',
      stage: 'dispatched',
      deliveryEvidenceStatus: 'verified',
      deviceReceiptId: `inb_disp_${reminder.reminderId}_v${reminder.version + 1}`,
      lastUpdatedAt: now,
      blockReason: null,
      silentFallbackUsed: false,
    };

    let pushBlocked = false;
    if (pushRequested) {
      if (pushPermission === 'denied') {
        pushBlocked = true;
        reminder.channels[pushChannel] = {
          channel: pushChannel,
          stage: 'generated',
          deliveryEvidenceStatus: 'blocked',
          deviceReceiptId: null,
          lastUpdatedAt: now,
          blockReason: 'PUSH_PERMISSION_DENIED',
          silentFallbackUsed: false,
        };
        reminder.failureReasons.push({
          failureId: `fail_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          channel: pushChannel,
          code: 'PUSH_PERMISSION_DENIED',
          reason:
            'Push channel denied by OS/user; zero silent fallback performed — item remains recoverable in internal inbox',
          occurredAt: now,
          silentFallbackUsed: false,
        });
      } else if (quietRequested && !quietApproved) {
        pushBlocked = true;
        reminder.channels[pushChannel] = {
          channel: pushChannel,
          stage: 'generated',
          deliveryEvidenceStatus: 'blocked',
          deviceReceiptId: null,
          lastUpdatedAt: now,
          blockReason: 'QUIET_HOURS_BYPASS_UNAPPROVED',
          silentFallbackUsed: false,
        };
        reminder.failureReasons.push({
          failureId: `fail_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          channel: pushChannel,
          code: 'QUIET_HOURS_BYPASS_UNAPPROVED',
          reason:
            'Quiet-hours bypass not separately approved; zero silent fallback performed',
          occurredAt: now,
          silentFallbackUsed: false,
        });
      } else {
        // Dispatched to device push — delivery evidence MUST remain 'unknown' until explicit device receipt arrives!
        reminder.channels[pushChannel] = {
          channel: pushChannel,
          stage: 'dispatched',
          deliveryEvidenceStatus: 'unknown',
          deviceReceiptId: null,
          lastUpdatedAt: now,
          blockReason: null,
          silentFallbackUsed: false,
        };
      }
    }

    // Advance top-level audit to `dispatched` if still at `generated`
    if (reminder.audit.currentStage === 'generated') {
      reminder.audit = ReminderDeliveryAuditSchema.parse({
        ...reminder.audit,
        currentStage: 'dispatched',
        stageHistory: [
          ...reminder.audit.stageHistory,
          { stage: 'dispatched', at: now },
        ],
      });
    }

    if (occurrenceKey !== undefined) {
      const occurrences = emittedOccurrences ?? new Set<string>();
      occurrences.add(occurrenceKey);
      this.emittedPeriodicOccurrences.set(reminder.reminderId, occurrences);
    }
    reminder.emittedCount += 1;
    reminder.version += 1;
    reminder.updatedAt = now;

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return {
      reminder: structuredClone(reminder),
      emitted: true,
      emittedCountDelta: 1,
      suppressedReason: null,
      pushBlocked,
      silentFallbackUsed: false,
      tenantVersion,
    };
  }

  /**
   * US-159: Advance reminder across the strict 5-stage audit (`generated -> dispatched -> delivered -> read -> handled`).
   * - Strictly enforces monotonic progression via `ReminderDeliveryAuditSchema`.
   * - Missing device receipt on `delivered` for push channels marks evidence `unknown` and refuses false `delivered`!
   * - Re-verifies authorization & eventVersion on final delivery.
   */
  advanceReminderStage(
    input: AdvanceReminderStageInput,
  ): { reminder: ManagedReminderRecord; tenantVersion: number } {
    const reminder = this.reminders.get(input.reminderId);
    if (!reminder || reminder.tenantId !== input.tenantId) {
      throw new RemindersP9Error(
        'REMINDER_NOT_FOUND',
        `Reminder "${input.reminderId}" not found`,
        404,
      );
    }

    if (!input.recipientAuthorized) {
      throw new RemindersP9Error(
        'RECIPIENT_AUTH_REVOKED',
        'Recipient authorization re-verification failed',
        403,
      );
    }

    if (input.expectedEventVersion !== reminder.eventVersion) {
      throw new RemindersP9Error(
        'STALE_EVENT_VERSION',
        `Event version mismatch: expected ${reminder.eventVersion}, got ${input.expectedEventVersion}`,
        409,
      );
    }

    const now = auditTimestamp(input.now ?? new Date().toISOString());

    const currentIdx = STAGE_ORDER.indexOf(reminder.audit.currentStage);
    const nextIdx = STAGE_ORDER.indexOf(input.nextStage);

    // Late receipt or backward transition after handled -> NEVER resurrect!
    if (reminder.audit.currentStage === 'handled' && nextIdx < currentIdx) {
      throw new RemindersP9Error(
        'HANDLED_STAGE_IMMUTABLE',
        'Handled reminder cannot regress to an earlier stage; use recordLateDeviceReceipt for late receipts',
        409,
      );
    }

    if (nextIdx <= currentIdx) {
      throw new RemindersP9Error(
        'NON_MONOTONIC_STAGE_TRANSITION',
        `Reminder stage must strictly advance (${reminder.audit.currentStage} -> ${input.nextStage} rejected)`,
        409,
      );
    }

    // US-159: Without verifiable device receipt evidence on push channels, MUST mark delivery evidence `unknown`
    const isPushChannel =
      input.channel === 'mac_push' || input.channel === 'ios_push';
    if (
      input.nextStage === 'delivered' &&
      isPushChannel &&
      (!input.deviceReceiptId || input.deviceReceiptId.trim().length === 0)
    ) {
      reminder.channels[input.channel] = {
        ...reminder.channels[input.channel],
        deliveryEvidenceStatus: 'unknown',
        deviceReceiptId: null,
        lastUpdatedAt: now,
        silentFallbackUsed: false,
      };
      reminder.updatedAt = now;
      throw new RemindersP9Error(
        'MISSING_DELIVERY_EVIDENCE_MARKED_UNKNOWN',
        'Cannot mark push channel delivered without verifiable device receipt; delivery evidence remains unknown',
        422,
      );
    }

    if (
      isPushChannel &&
      reminder.channels[input.channel].deliveryEvidenceStatus === 'blocked'
    ) {
      throw new RemindersP9Error(
        'CHANNEL_BLOCKED_NO_SILENT_FALLBACK',
        `Channel "${input.channel}" is blocked (${reminder.channels[input.channel].blockReason}); cannot mark ${input.nextStage}`,
        409,
      );
    }

    // Update channel audit
    reminder.channels[input.channel] = {
      channel: input.channel,
      stage: input.nextStage,
      deliveryEvidenceStatus:
        input.nextStage === 'dispatched' && isPushChannel
          ? 'unknown'
          : 'verified',
      deviceReceiptId:
        input.deviceReceiptId ??
        reminder.channels[input.channel].deviceReceiptId ??
        (input.channel === 'internal_inbox'
          ? `inb_${input.nextStage}_${reminder.reminderId}`
          : null),
      lastUpdatedAt: now,
      blockReason: null,
      silentFallbackUsed: false,
    };

    if (input.nextStage === 'read' && !reminder.milestones.viewedAt) {
      reminder.milestones.viewedAt = now;
    }
    if (input.nextStage === 'handled') {
      reminder.itemClosed = true;
      reminder.milestones.viewedAt = reminder.milestones.viewedAt ?? now;
    }

    reminder.audit = ReminderDeliveryAuditSchema.parse({
      ...reminder.audit,
      currentStage: input.nextStage,
      stageHistory: [
        ...reminder.audit.stageHistory,
        { stage: input.nextStage, at: now },
      ],
    });
    reminder.version += 1;
    reminder.updatedAt = now;

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { reminder: structuredClone(reminder), tenantVersion };
  }

  /**
   * US-159: Record a late device receipt (`delivered` or `read`) arriving after the reminder is already `handled`.
   * MUST NEVER resurrect the closed/handled item!
   */
  recordLateDeviceReceipt(
    input: RecordLateDeviceReceiptInput,
  ): LateDeviceReceiptResult {
    const reminder = this.reminders.get(input.reminderId);
    if (!reminder || reminder.tenantId !== input.tenantId) {
      throw new RemindersP9Error(
        'REMINDER_NOT_FOUND',
        `Reminder "${input.reminderId}" not found`,
        404,
      );
    }

    const now = auditTimestamp(input.now ?? new Date().toISOString());

    if (reminder.audit.currentStage !== 'handled' && !reminder.itemClosed) {
      throw new RemindersP9Error(
        'ITEM_NOT_HANDLED',
        'recordLateDeviceReceipt is only for late receipts arriving after an item is already handled/closed',
        409,
      );
    }

    reminder.lateReceiptsAudit.push({
      receiptId: input.receiptId,
      channel: input.channel,
      reportedStage: input.reportedStage,
      receivedAt: now,
      ignoredReason: 'ALREADY_HANDLED_NO_RESURRECTION',
      resurrected: false,
    });
    // Explicitly guarantee stage & closed state NEVER regress or reopen
    reminder.itemClosed = true;
    reminder.version += 1;
    reminder.updatedAt = now;

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return {
      reminder: structuredClone(reminder),
      resurrected: false,
      lateReceiptIgnored: true,
      tenantVersion,
    };
  }

  /**
   * US-081: Disable a reminder so it stops dispatching future runs while keeping history & failure reasons.
   */
  disableReminder(input: {
    reminderId: string;
    tenantId: string;
    reason: string;
    now?: string;
  }): { reminder: ManagedReminderRecord; tenantVersion: number } {
    const reminder = this.reminders.get(input.reminderId);
    if (!reminder || reminder.tenantId !== input.tenantId) {
      throw new RemindersP9Error(
        'REMINDER_NOT_FOUND',
        `Reminder "${input.reminderId}" not found`,
        404,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    reminder.disabled = true;
    reminder.disabledReason = input.reason.trim();
    reminder.version += 1;
    reminder.updatedAt = now;

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { reminder: structuredClone(reminder), tenantVersion };
  }

  // -------------------------------------------------------------------------
  // US-097: Mobile Single-Answer Resolving Shared Cross-Branch Question
  // -------------------------------------------------------------------------

  registerWaitingBranchQuestion(
    input: WaitingBranchQuestionInput,
  ): { item: ManagedWaitingBranchQuestion; tenantVersion: number } {
    assertIsoTimestamp(input.grantExpiresAt, 'grantExpiresAt');
    if (this.waitingQuestions.has(input.waitingItemId)) {
      throw new RemindersP9Error(
        'DUPLICATE_WAITING_ITEM',
        `Waiting branch question "${input.waitingItemId}" already exists`,
        409,
      );
    }

    const item: ManagedWaitingBranchQuestion = {
      ...input,
      status: 'waiting',
      resolvedAt: null,
      resolvedByActorId: null,
      answerText: null,
      receiptId: null,
      answerDigestSha256: null,
    };
    this.waitingQuestions.set(input.waitingItemId, item);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { item: structuredClone(item), tenantVersion };
  }

  private evaluateWaitingItemDisposition(
    item: ManagedWaitingBranchQuestion,
    sharedQuestionKey: string,
    nowMs: number,
  ): { disposition: SharedAnswerPreviewDisposition; reason: string } {
    if (item.sharedQuestionKey !== sharedQuestionKey) {
      return {
        disposition: 'skipped_unmatched_question',
        reason: `Question key "${item.sharedQuestionKey}" does not match "${sharedQuestionKey}"`,
      };
    }
    if (item.requiresIndependentApproval) {
      return {
        disposition: 'blocked_independent_approval_required',
        reason:
          'Item requires separate formal independent approval and cannot be cleared by a mobile single-answer',
      };
    }
    const expiresMs = Date.parse(item.grantExpiresAt);
    if (
      item.grantApprovalEpoch < item.currentApprovalEpoch ||
      expiresMs <= nowMs
    ) {
      return {
        disposition: 'blocked_expired_or_stale_grant',
        reason:
          'Grant is expired or superseded by a newer approval epoch; stale license cannot be reused',
      };
    }
    return {
      disposition: 'will_resolve',
      reason: 'Matches shared question key under active recipient authorization',
    };
  }

  /**
   * US-097: Preview which recipient-authorized waiting items will be resolved by one mobile answer.
   * Strictly scoped by `actorId` (recipient ownership) and `allowedProjectIds`.
   */
  previewMobileSingleAnswer(input: {
    tenantId: string;
    actorId: string;
    allowedProjectIds: readonly string[];
    sharedQuestionKey: string;
    now?: string;
  }): MobileSingleAnswerPreview {
    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');
    const nowMs = Date.parse(now);

    // Strictly scope to items belonging to this tenant, caller's projects, AND caller as recipient
    const visibleWaiting = Array.from(this.waitingQuestions.values()).filter(
      (q) =>
        q.tenantId === input.tenantId &&
        q.status === 'waiting' &&
        q.recipientActorId === input.actorId &&
        input.allowedProjectIds.includes(q.projectId),
    );

    const items: SharedAnswerPreviewItem[] = visibleWaiting.map((q) => {
      const evaluated = this.evaluateWaitingItemDisposition(
        q,
        input.sharedQuestionKey,
        nowMs,
      );
      return {
        waitingItemId: q.waitingItemId,
        workItemId: q.workItemId,
        branchId: q.branchId,
        recipientActorId: q.recipientActorId,
        sharedQuestionKey: q.sharedQuestionKey,
        requiresIndependentApproval: q.requiresIndependentApproval,
        disposition: evaluated.disposition,
        reason: evaluated.reason,
      };
    });

    const willResolveCount = items.filter(
      (i) => i.disposition === 'will_resolve',
    ).length;

    return {
      sharedQuestionKey: input.sharedQuestionKey,
      actorId: input.actorId,
      previewedAt: now,
      recipientsListed: Array.from(
        new Set(items.map((i) => i.recipientActorId)),
      ),
      items,
      willResolveCount,
      stillWaitingCount: items.length - willResolveCount,
    };
  }

  /**
   * US-097: Commit one mobile answer resolving ONLY matching recipient-authorized waiting items.
   * - Generates an individual receipt per resolved branch.
   * - Unmatched items AND independent-approval items remain strictly in `waiting`.
   * - Explicitly targeting another recipient's waiting item throws 403 `RECIPIENT_SCOPE_FORBIDDEN`.
   */
  commitMobileSingleAnswer(
    input: CommitMobileSingleAnswerInput,
  ): CommitMobileSingleAnswerResult {
    const answerText = input.answerText.trim();
    if (answerText.length === 0) {
      throw new RemindersP9Error(
        'EMPTY_ANSWER',
        'Mobile single-answer text must not be empty',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');
    const nowMs = Date.parse(now);

    // If caller explicitly targeted waitingItemIds, enforce strict recipient auth scope!
    if (input.targetWaitingItemIds && input.targetWaitingItemIds.length > 0) {
      for (const targetId of input.targetWaitingItemIds) {
        const target = this.waitingQuestions.get(targetId);
        if (!target || target.tenantId !== input.tenantId) {
          throw new RemindersP9Error(
            'WAITING_ITEM_NOT_FOUND',
            `Waiting item "${targetId}" not found`,
            404,
          );
        }
        if (
          target.recipientActorId !== input.actorId ||
          !input.allowedProjectIds.includes(target.projectId)
        ) {
          throw new RemindersP9Error(
            'RECIPIENT_SCOPE_FORBIDDEN',
            `Actor "${input.actorId}" is not authorized to answer waiting item "${targetId}" owned by "${target.recipientActorId}"`,
            403,
          );
        }
      }
    }

    const targetSet =
      input.targetWaitingItemIds && input.targetWaitingItemIds.length > 0
        ? new Set(input.targetWaitingItemIds)
        : null;

    const scopedWaiting = Array.from(this.waitingQuestions.values()).filter(
      (q) =>
        q.tenantId === input.tenantId &&
        q.status === 'waiting' &&
        q.recipientActorId === input.actorId &&
        input.allowedProjectIds.includes(q.projectId) &&
        (!targetSet || targetSet.has(q.waitingItemId)),
    );

    const resolvedWaitingItemIds: string[] = [];
    const stillWaitingItemIds: string[] = [];
    const blockedIndependentApprovalIds: string[] = [];
    const blockedExpiredOrStaleGrantIds: string[] = [];
    const receipts: MobileBranchAnswerReceipt[] = [];

    for (const item of scopedWaiting) {
      const { disposition } = this.evaluateWaitingItemDisposition(
        item,
        input.sharedQuestionKey,
        nowMs,
      );
      if (disposition === 'will_resolve') {
        const receiptId = `rcpt_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const digest = sha256Hex(
          JSON.stringify({
            waitingItemId: item.waitingItemId,
            branchId: item.branchId,
            sharedQuestionKey: input.sharedQuestionKey,
            answerText,
            actorId: input.actorId,
            now,
          }),
        );
        item.status = 'resolved';
        item.resolvedAt = now;
        item.resolvedByActorId = input.actorId;
        item.answerText = answerText;
        item.receiptId = receiptId;
        item.answerDigestSha256 = digest;

        resolvedWaitingItemIds.push(item.waitingItemId);
        receipts.push({
          receiptId,
          waitingItemId: item.waitingItemId,
          workItemId: item.workItemId,
          branchId: item.branchId,
          recipientActorId: item.recipientActorId,
          sharedQuestionKey: item.sharedQuestionKey,
          answerDigestSha256: digest,
          answeredByActorId: input.actorId,
          answeredAt: now,
        });
      } else {
        stillWaitingItemIds.push(item.waitingItemId);
        if (disposition === 'blocked_independent_approval_required') {
          blockedIndependentApprovalIds.push(item.waitingItemId);
        } else if (disposition === 'blocked_expired_or_stale_grant') {
          blockedExpiredOrStaleGrantIds.push(item.waitingItemId);
        }
      }
    }

    const tenantVersion =
      resolvedWaitingItemIds.length > 0
        ? this.bumpTenantVersion(input.tenantId)
        : this.getTenantVersion(input.tenantId);

    return {
      sharedQuestionKey: input.sharedQuestionKey,
      singleExecutionAuthority: true,
      resolvedWaitingItemIds,
      stillWaitingItemIds,
      blockedIndependentApprovalIds,
      blockedExpiredOrStaleGrantIds,
      receipts,
      tenantVersion,
    };
  }

  // -------------------------------------------------------------------------
  // US-118: Pre-Decision Counter-Examples (Candidate Zone Read-Only)
  // -------------------------------------------------------------------------

  createDecisionAnalysis(
    input: CreateDecisionAnalysisInput,
  ): { analysis: DecisionAnalysisRecord; tenantVersion: number } {
    if (input.options.length < 2) {
      throw new RemindersP9Error(
        'INSUFFICIENT_DECISION_OPTIONS',
        'Decision counter-example comparison requires at least 2 options',
        422,
      );
    }

    for (const opt of input.options) {
      if (
        opt.evidence.length === 0 ||
        opt.assumptions.length === 0 ||
        opt.counterExamples.length === 0 ||
        opt.minimumValidationAction.trim().length === 0
      ) {
        throw new RemindersP9Error(
          'INCOMPLETE_DECISION_OPTION',
          `Option "${opt.optionId}" must include non-empty evidence, assumptions, counterExamples, and minimumValidationAction`,
          422,
        );
      }
    }

    const now = auditTimestamp(input.now ?? new Date().toISOString());

    const analysisId =
      input.analysisId ?? `dec_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    if (this.decisionAnalyses.has(analysisId)) {
      throw new RemindersP9Error(
        'DUPLICATE_ANALYSIS_ID',
        `Decision analysis "${analysisId}" already exists`,
        409,
      );
    }

    const rankedOptions = scoreAndRankOptions(input.options, input.weights);
    const contentSha256 = sha256Hex(
      JSON.stringify({
        title: input.title,
        weights: input.weights,
        options: input.options,
      }),
    );

    const candidateRecord = KnowledgeCandidateSchema.parse({
      candidateId: `kc_${analysisId}`,
      tenantId: input.tenantId,
      projectId: input.projectId,
      zone: 'candidate_only',
      sourceWriteAllowed: false,
      autoEnableAllowed: false,
      kind: 'workflow_pattern',
      title: input.title,
      sourceRef: `decision:${analysisId}`,
      contentSha256,
      status: 'candidate_pending_review',
      reviewedByActorId: null,
      reviewedAt: null,
      createdAt: now,
    });

    const analysis: DecisionAnalysisRecord = {
      analysisId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      title: input.title,
      version: 1,
      status: 'comparing',
      zone: 'candidate_only',
      sourceWriteAllowed: false,
      autoEnableAllowed: false,
      externalTasksEnabled: false,
      weights: { ...input.weights },
      rankedOptions,
      lastRankingChanges: [],
      revisitCondition: null,
      revisitDueAt: null,
      deferredByActorId: null,
      deferredAt: null,
      candidateRecord,
      createdByActorId: input.createdByActorId,
      createdAt: now,
      updatedAt: now,
    };

    this.decisionAnalyses.set(analysisId, analysis);
    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { analysis: structuredClone(analysis), tenantVersion };
  }

  /**
   * US-118: Reweight one or more criteria and explain deterministically why option ranking shifted.
   */
  reweightDecisionAnalysis(
    input: ReweightDecisionInput,
  ): { analysis: DecisionAnalysisRecord; tenantVersion: number } {
    const analysis = this.decisionAnalyses.get(input.analysisId);
    if (!analysis || analysis.tenantId !== input.tenantId) {
      throw new RemindersP9Error(
        'ANALYSIS_NOT_FOUND',
        `Decision analysis "${input.analysisId}" not found`,
        404,
      );
    }

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    const prevById = new Map(
      analysis.rankedOptions.map((o) => [
        o.optionId,
        { rank: o.rank, score: o.weightedScore },
      ]),
    );
    const oldWeights = { ...analysis.weights };
    const changedCriteria = Object.keys({
      ...oldWeights,
      ...input.newWeights,
    }).filter((k) => oldWeights[k] !== input.newWeights[k]);

    const nextRanked = scoreAndRankOptions(
      analysis.rankedOptions,
      input.newWeights,
    );

    const explanations: RankingChangeExplanation[] = nextRanked.map((opt) => {
      const prev = prevById.get(opt.optionId)!;
      const deltaScore = Math.round((opt.weightedScore - prev.score) * 100) / 100;
      const rankShift =
        prev.rank === opt.rank
          ? `remained #${opt.rank}`
          : `moved from #${prev.rank} to #${opt.rank}`;
      const weightSummary =
        changedCriteria.length > 0
          ? changedCriteria
              .map(
                (k) =>
                  `${k}: ${oldWeights[k] ?? 0} -> ${input.newWeights[k] ?? 0}`,
              )
              .join(', ')
          : 'no weight delta';
      return {
        optionId: opt.optionId,
        previousRank: prev.rank,
        newRank: opt.rank,
        previousScore: prev.score,
        newScore: opt.weightedScore,
        deltaScore,
        explanation: `Option "${opt.title}" ${rankShift} (score ${prev.score} -> ${opt.weightedScore}, delta ${deltaScore >= 0 ? '+' : ''}${deltaScore}) due to weight shift [${weightSummary}]`,
      };
    });

    analysis.weights = { ...input.newWeights };
    analysis.rankedOptions = nextRanked;
    analysis.lastRankingChanges = explanations;
    analysis.version += 1;
    analysis.updatedAt = now;

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { analysis: structuredClone(analysis), tenantVersion };
  }

  /**
   * US-118: Defer a decision explicitly and register mandatory revisit conditions + revisit date.
   */
  deferDecisionAnalysis(
    input: DeferDecisionInput,
  ): { analysis: DecisionAnalysisRecord; tenantVersion: number } {
    const analysis = this.decisionAnalyses.get(input.analysisId);
    if (!analysis || analysis.tenantId !== input.tenantId) {
      throw new RemindersP9Error(
        'ANALYSIS_NOT_FOUND',
        `Decision analysis "${input.analysisId}" not found`,
        404,
      );
    }

    if (!input.revisitCondition || input.revisitCondition.trim().length === 0) {
      throw new RemindersP9Error(
        'DEFER_REQUIRES_REVISIT_CONDITION',
        'Deferring a decision requires an explicit revisitCondition',
        422,
      );
    }
    assertIsoTimestamp(input.revisitDueAt, 'revisitDueAt');

    const now = input.now ?? new Date().toISOString();
    assertIsoTimestamp(now, 'now');

    analysis.status = 'deferred';
    analysis.revisitCondition = input.revisitCondition.trim();
    analysis.revisitDueAt = input.revisitDueAt;
    analysis.deferredByActorId = input.actorId;
    analysis.deferredAt = now;
    analysis.version += 1;
    analysis.updatedAt = now;

    const tenantVersion = this.bumpTenantVersion(input.tenantId);
    return { analysis: structuredClone(analysis), tenantVersion };
  }

  // -------------------------------------------------------------------------
  // Query helpers
  // -------------------------------------------------------------------------

  getReminder(
    tenantId: string,
    reminderId: string,
  ): ManagedReminderRecord | null {
    const found = this.reminders.get(reminderId);
    if (!found || found.tenantId !== tenantId) return null;
    return structuredClone(found);
  }

  listReminders(
    tenantId: string,
    recipientActorId?: string,
    allowedProjectIds?: readonly string[],
  ): ManagedReminderRecord[] {
    return Array.from(this.reminders.values())
      .filter((r) => {
        if (r.tenantId !== tenantId) return false;
        if (recipientActorId && r.recipientActorId !== recipientActorId) {
          return false;
        }
        if (allowedProjectIds && !allowedProjectIds.includes(r.projectId)) {
          return false;
        }
        return true;
      })
      .map((r) => structuredClone(r));
  }

  listWaitingQuestions(
    tenantId: string,
    recipientActorId?: string,
    allowedProjectIds?: readonly string[],
  ): ManagedWaitingBranchQuestion[] {
    return Array.from(this.waitingQuestions.values())
      .filter((q) => {
        if (q.tenantId !== tenantId) return false;
        if (recipientActorId && q.recipientActorId !== recipientActorId) {
          return false;
        }
        if (allowedProjectIds && !allowedProjectIds.includes(q.projectId)) {
          return false;
        }
        return true;
      })
      .map((q) => structuredClone(q));
  }

  getDecisionAnalysis(
    tenantId: string,
    analysisId: string,
  ): DecisionAnalysisRecord | null {
    const found = this.decisionAnalyses.get(analysisId);
    if (!found || found.tenantId !== tenantId) return null;
    return structuredClone(found);
  }

  listDecisionAnalyses(
    tenantId: string,
    allowedProjectIds?: readonly string[],
  ): DecisionAnalysisRecord[] {
    return Array.from(this.decisionAnalyses.values())
      .filter((a) => {
        if (a.tenantId !== tenantId) return false;
        if (allowedProjectIds && !allowedProjectIds.includes(a.projectId)) {
          return false;
        }
        return true;
      })
      .map((a) => structuredClone(a));
  }
}

declare global {
  var __opcorbitRemindersP9Service: RemindersP9Service | undefined;
}

export function getRemindersP9Service(): RemindersP9Service {
  if (!globalThis.__opcorbitRemindersP9Service) {
    globalThis.__opcorbitRemindersP9Service = new RemindersP9Service();
  }
  return globalThis.__opcorbitRemindersP9Service;
}

export function resetRemindersP9Service(): RemindersP9Service {
  globalThis.__opcorbitRemindersP9Service = new RemindersP9Service();
  return globalThis.__opcorbitRemindersP9Service;
}
