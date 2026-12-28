import { z } from 'zod';
import {
  ActorIdSchema,
  ExecutionModeSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';

/**
 * Wave 3 Extended Contracts (`54` US):
 * - P1 Outcomes & Follow-ups (`US-050..053`)
 * - P2 Session Enhancements (`US-084..089, 112, 114`)
 * - P3 File/Screenshot Review & Anchor Annotations (`US-074, 082, 125, 127`)
 * - P4 Multi-Skill & Knowledge Candidate Zone (`US-097, 118..121, 135`)
 * - P5 Read-Only Engineering Evidence Review (`US-128..129, 131..133`)
 * - P6 Quick Capture & Undoable Pre-Classification (`US-143..145`)
 * - P7 Synthetic Mail & Stop-Follow-Up Gate (`US-146..149`)
 * - P8 Weekly/Monthly Billing & Coverage Gap (`US-155, 163`)
 * - P9 Reminders & Delivery Audit (`US-081, 159`)
 * - P10 Retain-Tool Handoff, Takeover & Migration (`US-083, 113, 115, 164`)
 * - P11 Research Bot Citations (`US-075`)
 * - L2 + OPT (`US-154, 156..157, 161..162, 116..117, 130`)
 * - S2 Read-Only BYOK Dual-Slot Parallelism (`US-078, 094..095`)
 */

// ---------------------------------------------------------------------------
// P1: Outcomes & Follow-ups (US-050..053)
// ---------------------------------------------------------------------------

export const WorkOutcomeStatusSchema = z.enum([
  'draft',
  'open_followup',
  'awaiting_confirmation',
  'completed',
  'archived',
]);

export const WorkOutcomeRecordSchema = z.object({
  outcomeId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  sourceKind: z.enum(['opportunity', 'release', 'conversation', 'work_node']),
  sourceId: z.string().min(3).max(128),
  ownerActorId: ActorIdSchema,
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(2000),
  status: WorkOutcomeStatusSchema,
  followUpDueAt: IsoTimestampSchema.nullable(),
  externalAutoSendBlocked: z.literal(true),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

export type WorkOutcomeRecord = z.infer<typeof WorkOutcomeRecordSchema>;

// ---------------------------------------------------------------------------
// P2: Session Enhancements (US-084..089, 112, 114)
// ---------------------------------------------------------------------------

export const PreviewConversionTargetSchema = z.object({
  previewId: z.string().min(3).max(128),
  disposition: z.enum(['work_item', 'draft']),
  targetId: z.string().min(3).max(128),
  title: z.string().min(1).max(240),
});

export const SessionPreviewConversionSchema = z
  .object({
    conversionId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    conversationId: z.string().min(4).max(128),
    previewCount: z.number().int().min(1).max(10),
    targets: z.array(PreviewConversionTargetSchema).min(1).max(10),
    createdWorkItemCount: z.number().int().nonnegative(),
    createdDraftCount: z.number().int().nonnegative(),
    createdAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.targets.length !== val.previewCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['targets'],
        message: 'targets length must equal previewCount',
      });
    }
    const workItems = val.targets.filter(
      (t) => t.disposition === 'work_item',
    ).length;
    const drafts = val.targets.filter((t) => t.disposition === 'draft').length;
    if (workItems !== val.createdWorkItemCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['createdWorkItemCount'],
        message: 'createdWorkItemCount must match work_item targets count',
      });
    }
    if (drafts !== val.createdDraftCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['createdDraftCount'],
        message: 'createdDraftCount must match draft targets count',
      });
    }
  });

export type SessionPreviewConversion = z.infer<
  typeof SessionPreviewConversionSchema
>;

export const OffScreenDiffSummarySchema = z.object({
  diffId: z.string().min(4).max(128),
  conversationId: z.string().min(4).max(128),
  beforeTurnCount: z.number().int().nonnegative(),
  afterTurnCount: z.number().int().nonnegative(),
  changedFields: z.array(z.string().min(1)).min(1),
  summaryText: z.string().min(1).max(2000),
  capturedAt: IsoTimestampSchema,
});

export type OffScreenDiffSummary = z.infer<typeof OffScreenDiffSummarySchema>;

export const CrossBotVerificationSchema = z
  .object({
    verificationId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    primaryBotId: z.string().min(3).max(128),
    verifierBotId: z.string().min(3).max(128),
    sourceArtifactSha256: Sha256HexSchema,
    verdict: z.enum(['consistent', 'conflict_detected', 'insufficient_evidence']),
    findings: z.array(z.string().min(1)),
    verifiedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.primaryBotId === val.verifierBotId) {
      ctx.addIssue({
        code: 'custom',
        path: ['verifierBotId'],
        message: 'Cross-bot verification requires a distinct verifierBotId',
      });
    }
  });

export type CrossBotVerification = z.infer<typeof CrossBotVerificationSchema>;

export const SessionForkOrCompressionSchema = z.object({
  operationId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  sourceConversationId: z.string().min(4).max(128),
  kind: z.enum(['compress_summary', 'fork_branch', 'scoped_memory_pin', 'collab_template']),
  resultConversationId: z.string().min(4).max(128).nullable(),
  preservedEvidenceDigest: Sha256HexSchema,
  pinnedMemoryScope: z.enum(['conversation_only', 'project_only']).optional(),
  templateName: z.string().min(1).max(160).optional(),
  createdByActorId: ActorIdSchema,
  createdAt: IsoTimestampSchema,
});

export type SessionForkOrCompression = z.infer<
  typeof SessionForkOrCompressionSchema
>;

// ---------------------------------------------------------------------------
// P3: File/Screenshot Review & Anchor Annotations (US-074, 082, 125, 127)
// ---------------------------------------------------------------------------

export const AnnotationAnchorStatusSchema = z.enum([
  'attached',
  'anchor_lost_reselect_required',
  'reattached',
]);

export const DeliverableAnnotationSchema = z
  .object({
    annotationId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    deliverableId: z.string().min(3).max(128),
    artifactVersion: z.number().int().min(1),
    artifactSha256: Sha256HexSchema,
    mediaKind: z.enum(['document_text', 'screenshot_region', 'pdf_page']),
    anchorSelector: z.string().min(1).max(512),
    anchorStatus: AnnotationAnchorStatusSchema,
    requiresReselectOnLostAnchor: z.literal(true),
    versionedResignRequired: z.boolean(),
    commentText: z.string().min(1).max(2000),
    authorActorId: ActorIdSchema,
    createdAt: IsoTimestampSchema,
    updatedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.anchorStatus === 'anchor_lost_reselect_required' &&
      !val.versionedResignRequired
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['versionedResignRequired'],
        message:
          'Lost anchor requires explicit re-selection and versioned re-sign before approval',
      });
    }
  });

export type DeliverableAnnotation = z.infer<typeof DeliverableAnnotationSchema>;

export const DeliverableSuiteRetrievalSchema = z.object({
  suiteId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  opportunityId: z.string().min(3).max(128),
  releaseId: z.string().min(3).max(128),
  artifactIds: z.array(z.string().min(3)).min(1),
  suiteDigestSha256: Sha256HexSchema,
  retrievedAt: IsoTimestampSchema,
});

export type DeliverableSuiteRetrieval = z.infer<
  typeof DeliverableSuiteRetrievalSchema
>;

// ---------------------------------------------------------------------------
// P4: Multi-Skill & Knowledge Candidate Zone (US-097, 118..121, 135)
// ---------------------------------------------------------------------------

export const KnowledgeCandidateStatusSchema = z.enum([
  'candidate_pending_review',
  'approved_for_manual_enable',
  'rejected',
  'archived',
]);

export const KnowledgeCandidateSchema = z.object({
  candidateId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  zone: z.literal('candidate_only'),
  sourceWriteAllowed: z.literal(false),
  autoEnableAllowed: z.literal(false),
  kind: z.enum(['knowledge_snippet', 'skill_draft', 'workflow_pattern']),
  title: z.string().min(1).max(240),
  sourceRef: z.string().min(1).max(256),
  contentSha256: Sha256HexSchema,
  status: KnowledgeCandidateStatusSchema,
  reviewedByActorId: ActorIdSchema.nullable(),
  reviewedAt: IsoTimestampSchema.nullable(),
  createdAt: IsoTimestampSchema,
});

export type KnowledgeCandidate = z.infer<typeof KnowledgeCandidateSchema>;

// ---------------------------------------------------------------------------
// P5: Read-Only Engineering Evidence Review (US-128..129, 131..133)
// ---------------------------------------------------------------------------

export const EngineeringEvidenceStageSchema = z.enum([
  'modified',
  'merged',
  'deployed',
]);

export const EngineeringEvidenceReviewSchema = z
  .object({
    reviewId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    readOnly: z.literal(true),
    engineeringExecutionForbidden: z.literal(true),
    stage: EngineeringEvidenceStageSchema,
    commitSha: z.string().regex(/^[a-f0-9]{7,40}$/),
    prNumber: z.number().int().positive().nullable(),
    deploymentRef: z.string().min(1).max(160).nullable(),
    evidenceSummary: z.string().min(1).max(2000),
    reviewedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.stage === 'deployed' && !val.deploymentRef) {
      ctx.addIssue({
        code: 'custom',
        path: ['deploymentRef'],
        message: 'deployed stage requires an explicit deploymentRef',
      });
    }
    if (val.stage === 'modified' && val.deploymentRef !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['deploymentRef'],
        message: 'modified stage must not claim a deploymentRef',
      });
    }
  });

export type EngineeringEvidenceReview = z.infer<
  typeof EngineeringEvidenceReviewSchema
>;

// ---------------------------------------------------------------------------
// P6: Quick Capture & Undoable Pre-Classification (US-143..145)
// ---------------------------------------------------------------------------

export const QuickCaptureStatusSchema = z.enum([
  'pre_classified',
  'confirmed',
  'undone',
]);

export const QuickCaptureItemSchema = z
  .object({
    captureId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    actorId: ActorIdSchema,
    rawContent: z.string().min(1).max(4000),
    suggestedCategory: z.enum([
      'opportunity_note',
      'followup_todo',
      'deliverable_feedback',
      'knowledge_candidate',
    ]),
    classificationStatus: QuickCaptureStatusSchema,
    undoable: z.literal(true),
    undoToken: z.string().min(6).max(128),
    undoneAt: IsoTimestampSchema.nullable(),
    createdAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.classificationStatus === 'undone' && !val.undoneAt) {
      ctx.addIssue({
        code: 'custom',
        path: ['undoneAt'],
        message: 'undone classificationStatus requires undoneAt timestamp',
      });
    }
  });

export type QuickCaptureItem = z.infer<typeof QuickCaptureItemSchema>;

// ---------------------------------------------------------------------------
// P7: Synthetic Mail & Stop-Follow-Up Gate (US-146..149)
// ---------------------------------------------------------------------------

export const SyntheticMailOverdueTierSchema = z.enum([
  'on_time',
  'overdue_72h',
  'overdue_7d',
]);

export const SyntheticMailThreadSchema = z
  .object({
    threadId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    syntheticOnly: z.literal(true),
    externalSendBlocked: z.literal(true),
    primaryMailboxAlias: z.string().min(3).max(128),
    aliasThreadIds: z.array(z.string().min(3)).min(1),
    overdueTier: SyntheticMailOverdueTierSchema,
    hoursSinceLastResponse: z.number().nonnegative(),
    stopFollowUpTriggered: z.boolean(),
    stopReason: z.string().min(1).max(240).nullable(),
    nextFollowUpAllowed: z.boolean(),
    updatedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.stopFollowUpTriggered && val.nextFollowUpAllowed) {
      ctx.addIssue({
        code: 'custom',
        path: ['nextFollowUpAllowed'],
        message:
          'Stop-follow-up gate must block nextFollowUpAllowed across all alias threads once triggered',
      });
    }
    if (val.stopFollowUpTriggered && !val.stopReason) {
      ctx.addIssue({
        code: 'custom',
        path: ['stopReason'],
        message: 'stopFollowUpTriggered requires a stopReason',
      });
    }
    if (val.overdueTier === 'overdue_72h' && val.hoursSinceLastResponse < 72) {
      ctx.addIssue({
        code: 'custom',
        path: ['hoursSinceLastResponse'],
        message: 'overdue_72h requires hoursSinceLastResponse >= 72',
      });
    }
    if (val.overdueTier === 'overdue_7d' && val.hoursSinceLastResponse < 168) {
      ctx.addIssue({
        code: 'custom',
        path: ['hoursSinceLastResponse'],
        message: 'overdue_7d requires hoursSinceLastResponse >= 168 (7 days)',
      });
    }
  });

export type SyntheticMailThread = z.infer<typeof SyntheticMailThreadSchema>;

// ---------------------------------------------------------------------------
// P8: Weekly/Monthly Billing & Coverage Gap (US-155, 163)
// ---------------------------------------------------------------------------

export const BillingCycleReportSchema = z
  .object({
    reportId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    periodKind: z.enum(['weekly', 'monthly']),
    earlyWindowDays: z.number().int().positive(),
    lateWindowDays: z.number().int().positive(),
    knownActualPaidCents: z.number().int().nonnegative(),
    unknownCostItemCount: z.number().int().nonnegative(),
    unknownCostRankHidden: z.literal(true),
    coverageGapCents: z.number().int().nonnegative(),
    autoRenewEnabled: z.literal(false),
    generatedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.periodKind === 'monthly' &&
      val.earlyWindowDays + val.lateWindowDays !== 30
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['lateWindowDays'],
        message:
          'Monthly split report (e.g. 8/22-day split) must sum to a 30-day cycle',
      });
    }
  });

export type BillingCycleReport = z.infer<typeof BillingCycleReportSchema>;

// ---------------------------------------------------------------------------
// P9: Reminders & Delivery Audit (US-081, 159)
// ---------------------------------------------------------------------------

export const ReminderDeliveryStageSchema = z.enum([
  'generated',
  'dispatched',
  'delivered',
  'read',
  'handled',
]);

export const ReminderDeliveryAuditSchema = z
  .object({
    reminderId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    recipientActorId: ActorIdSchema,
    currentStage: ReminderDeliveryStageSchema,
    stageHistory: z
      .array(
        z.object({
          stage: ReminderDeliveryStageSchema,
          at: IsoTimestampSchema,
        }),
      )
      .min(1),
  })
  .superRefine((val, ctx) => {
    const order = ['generated', 'dispatched', 'delivered', 'read', 'handled'];
    let lastIdx = -1;
    for (let i = 0; i < val.stageHistory.length; i += 1) {
      const entry = val.stageHistory[i];
      if (!entry) continue;
      const idx = order.indexOf(entry.stage);
      if (idx <= lastIdx) {
        ctx.addIssue({
          code: 'custom',
          path: ['stageHistory', i, 'stage'],
          message:
            'stageHistory must strictly advance in generated -> dispatched -> delivered -> read -> handled order',
        });
      }
      lastIdx = idx;
    }
    const lastStage = val.stageHistory[val.stageHistory.length - 1]?.stage;
    if (lastStage !== val.currentStage) {
      ctx.addIssue({
        code: 'custom',
        path: ['currentStage'],
        message: 'currentStage must match the last stageHistory entry',
      });
    }
  });

export type ReminderDeliveryAudit = z.infer<typeof ReminderDeliveryAuditSchema>;

// ---------------------------------------------------------------------------
// P10: Retain-Tool Handoff, Takeover & Migration (US-083, 113, 115, 164)
// ---------------------------------------------------------------------------

export const RetainToolHandoffSchema = z.object({
  handoffId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  kind: z.enum(['retain_tool_handoff', 'operator_takeover', 'workspace_migration']),
  retainOriginalTool: z.boolean(),
  fromActorId: ActorIdSchema,
  toActorId: ActorIdSchema,
  stateDigestSha256: Sha256HexSchema,
  rollbackSupported: z.literal(true),
  createdAt: IsoTimestampSchema,
});

export type RetainToolHandoff = z.infer<typeof RetainToolHandoffSchema>;

// ---------------------------------------------------------------------------
// P11: Research Bot Citations (US-075)
// ---------------------------------------------------------------------------

export const ResearchCitationRecordSchema = z
  .object({
    citationId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    url: z.url(),
    urlAuthorized: z.boolean(),
    networkRequestsMade: z.number().int().nonnegative(),
    status: z.enum(['verified_cited', 'blocked_unauthorized_url']),
    contentSha256: Sha256HexSchema.nullable(),
    checkedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (!val.urlAuthorized) {
      if (val.networkRequestsMade !== 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['networkRequestsMade'],
          message:
            'Unauthorized URL must trigger ZERO outbound network requests (US-075)',
        });
      }
      if (val.status !== 'blocked_unauthorized_url') {
        ctx.addIssue({
          code: 'custom',
          path: ['status'],
          message: 'Unauthorized URL must have status blocked_unauthorized_url',
        });
      }
    }
  });

export type ResearchCitationRecord = z.infer<
  typeof ResearchCitationRecordSchema
>;

// ---------------------------------------------------------------------------
// L2 + OPT (US-154, 156..157, 161..162, 116..117, 130)
// ---------------------------------------------------------------------------

export const ExtendedLifecycleOptRecordSchema = z.object({
  recordId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  usId: z.enum([
    'US-116',
    'US-117',
    'US-130',
    'US-154',
    'US-156',
    'US-157',
    'US-161',
    'US-162',
  ]),
  category: z.enum(['l2_lifecycle', 'opt_enhancement']),
  explicitOptIn: z.boolean(),
  nonDestructive: z.literal(true),
  auditSummary: z.string().min(1).max(1000),
  recordedAt: IsoTimestampSchema,
});

export type ExtendedLifecycleOptRecord = z.infer<
  typeof ExtendedLifecycleOptRecordSchema
>;

// ---------------------------------------------------------------------------
// S2: Read-Only BYOK Dual-Slot Parallelism (US-078, 094..095)
// ---------------------------------------------------------------------------

export const S2SlotExecutionSchema = z.object({
  slotIndex: z.union([z.literal(1), z.literal(2)]),
  nodeId: z.string().min(3).max(128),
  startedAt: IsoTimestampSchema,
  endedAt: IsoTimestampSchema,
});

export const S2DualSlotRunSchema = z
  .object({
    runId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    workGraphId: z.string().min(3).max(128),
    executionMode: z.literal('byok'),
    readOnly: z.literal(true),
    maxConcurrentSlots: z.literal(2),
    activeSlots: z.number().int().min(0).max(2),
    subGraphNodeCount: z.number().int().min(1).max(8),
    overlapWindowMs: z.number().int().nonnegative(),
    downgradedToS1: z.boolean(),
    downgradeReason: z.string().min(1).max(240).nullable(),
    status: z.enum([
      'running_parallel',
      'completed_parallel',
      'downgraded_s1_completed',
      'aborted_revoked',
    ]),
    slots: z.array(S2SlotExecutionSchema).max(2),
    createdAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.status === 'completed_parallel' && val.overlapWindowMs <= 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['overlapWindowMs'],
        message:
          'S2 completed_parallel requires real measured overlapWindowMs > 0',
      });
    }
    if (val.downgradedToS1 && !val.downgradeReason) {
      ctx.addIssue({
        code: 'custom',
        path: ['downgradeReason'],
        message: 'Safe downgrade to S1 requires an explicit downgradeReason',
      });
    }
    if (val.status === 'downgraded_s1_completed' && !val.downgradedToS1) {
      ctx.addIssue({
        code: 'custom',
        path: ['downgradedToS1'],
        message: 'downgraded_s1_completed status must set downgradedToS1 = true',
      });
    }
  });

export type S2DualSlotRun = z.infer<typeof S2DualSlotRunSchema>;

export const ExtendedW3ExecutionModeGuardSchema = ExecutionModeSchema;
