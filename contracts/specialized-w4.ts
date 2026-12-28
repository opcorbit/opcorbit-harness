import { z } from 'zod';
import {
  ActorIdSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';

/**
 * Wave 4 Specialized Contracts (`8` US -> `164/164` total):
 * - G1 (`US-110`): 04 independent marketing campaign plan
 * - G2 (`US-122`): Strict selection isolation proof (0 out-of-selection / hidden / EXIF bytes)
 * - G3 (`US-137`) & D2a (`US-136`): Desktop/CLI/Mobile provenance & dual-tool same-version review
 * - G4 (`US-153`): Antigravity -> Grok Bot controlled single-hop Q&A
 * - D1a (`US-107`) & D4a (`US-160`): 4-topology host continuity & DST-safe missed-run recovery
 * - D3a (`US-158`): Personal automation draft/preview/activate separation (internal todo ONLY)
 */

// ---------------------------------------------------------------------------
// G1 (US-110): 04 Independent Marketing Campaign Plan
// ---------------------------------------------------------------------------

export const CampaignPlanStatusSchema = z.enum([
  'draft',
  'active',
  'revised',
  'archived',
]);

export const CampaignPlanSchema = z
  .object({
    planId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    opportunityId: z.string().min(3).max(128),
    independentVersion: z.number().int().min(1),
    title: z.string().min(1).max(240),
    status: CampaignPlanStatusSchema,
    linkedOnePagerReleaseIds: z.array(z.string().min(3)),
    revisionTriggeredInvalidation: z.boolean(),
    invalidatedOnePagerIds: z.array(z.string().min(3)),
    externalDistributionForbidden: z.literal(true),
    ownerActorId: ActorIdSchema,
    updatedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.revisionTriggeredInvalidation &&
      val.linkedOnePagerReleaseIds.length > 0 &&
      val.invalidatedOnePagerIds.length === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['invalidatedOnePagerIds'],
        message:
          'Campaign plan revision must invalidate linked one-pagers (US-110)',
      });
    }
  });

export type CampaignPlan = z.infer<typeof CampaignPlanSchema>;

// ---------------------------------------------------------------------------
// G2 (US-122): Strict Selection Isolation Proof
// ---------------------------------------------------------------------------

export const StrictSelectionIsolationProofSchema = z
  .object({
    proofId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    selectionSha256: Sha256HexSchema,
    selectedBytes: z.number().int().nonnegative(),
    outOfSelectionBytes: z.literal(0),
    hiddenFieldsBytes: z.literal(0),
    exifMetadataBytes: z.literal(0),
    proofStatus: z.enum(['proven_isolated', 'unprovable_zero_outbound']),
    outboundBlocked: z.boolean(),
    outboundPayloadBytes: z.number().int().nonnegative(),
    verifiedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.proofStatus === 'unprovable_zero_outbound') {
      if (!val.outboundBlocked || val.outboundPayloadBytes !== 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['outboundPayloadBytes'],
          message:
            'Unprovable selection isolation must fail closed with outboundBlocked=true and 0 outbound bytes (US-122)',
        });
      }
    }
  });

export type StrictSelectionIsolationProof = z.infer<
  typeof StrictSelectionIsolationProofSchema
>;

// ---------------------------------------------------------------------------
// G3 (US-137) & D2a (US-136): Provenance & Dual-Tool Same-Version Review
// ---------------------------------------------------------------------------

export const ClientSurfaceKindSchema = z.enum([
  'desktop_tauri',
  'cli',
  'mobile_ios',
  'web',
]);

export const SessionProvenanceRecordSchema = z.object({
  provenanceId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  sessionId: z.string().min(6).max(128),
  clientSurface: ClientSurfaceKindSchema,
  sourceToolId: z.string().min(2).max(128),
  provenanceSeparated: z.literal(true),
  targetVersionDigest: Sha256HexSchema,
  recordedAt: IsoTimestampSchema,
});

export type SessionProvenanceRecord = z.infer<
  typeof SessionProvenanceRecordSchema
>;

export const DualToolReviewEntrySchema = z.object({
  toolId: z.string().min(2).max(128),
  clientSurface: ClientSurfaceKindSchema,
  reviewedDigest: Sha256HexSchema,
  verdict: z.enum(['approved', 'changes_requested', 'blocked']),
  reviewedAt: IsoTimestampSchema,
});

export const DualToolSameVersionReviewSchema = z
  .object({
    reviewPairId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    targetVersionDigest: Sha256HexSchema,
    toolA: DualToolReviewEntrySchema,
    toolB: DualToolReviewEntrySchema,
  })
  .superRefine((val, ctx) => {
    if (val.toolA.toolId === val.toolB.toolId) {
      ctx.addIssue({
        code: 'custom',
        path: ['toolB', 'toolId'],
        message: 'Dual-tool review requires two distinct tools (US-136)',
      });
    }
    if (
      val.toolA.reviewedDigest !== val.targetVersionDigest ||
      val.toolB.reviewedDigest !== val.targetVersionDigest
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['targetVersionDigest'],
        message:
          'Both tools must review the exact same targetVersionDigest (US-136)',
      });
    }
  });

export type DualToolSameVersionReview = z.infer<
  typeof DualToolSameVersionReviewSchema
>;

// ---------------------------------------------------------------------------
// G4 (US-153): Antigravity -> Grok Bot Controlled Single-Hop Q&A
// ---------------------------------------------------------------------------

export const ControlledSingleHopQaSchema = z
  .object({
    qaId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    sourceAgent: z.literal('antigravity'),
    targetAgent: z.literal('grok_bot'),
    hopCount: z.literal(1),
    callbackAllowed: z.literal(false),
    fifthExecutionPathForbidden: z.literal(true),
    requestedCorrelationId: z.string().min(4).max(128),
    responseCorrelationId: z.string().min(4).max(128),
    status: z.enum(['answered', 'adopted_once', 'rejected_wrong_id']),
    oneTimeAdopted: z.boolean(),
    adoptionCount: z.number().int().min(0).max(1),
    createdAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    const idMatches = val.requestedCorrelationId === val.responseCorrelationId;
    if (!idMatches) {
      if (
        val.status !== 'rejected_wrong_id' ||
        val.oneTimeAdopted ||
        val.adoptionCount !== 0
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['responseCorrelationId'],
          message:
            'Mismatched correlation ID must be rejected_wrong_id with zero adoption (US-153)',
        });
      }
    }
    if (val.oneTimeAdopted && val.adoptionCount !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['adoptionCount'],
        message: 'oneTimeAdopted=true requires adoptionCount === 1',
      });
    }
    if (!val.oneTimeAdopted && val.adoptionCount !== 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['adoptionCount'],
        message: 'oneTimeAdopted=false requires adoptionCount === 0',
      });
    }
  });

export type ControlledSingleHopQa = z.infer<typeof ControlledSingleHopQaSchema>;

// ---------------------------------------------------------------------------
// D1a (US-107) & D4a (US-160): 4-Topology Host Continuity & DST-Safe Recovery
// ---------------------------------------------------------------------------

export const HostTopologyKindSchema = z.enum([
  'single_mac',
  'dual_mac_lan',
  'mac_plus_n1x_lan',
  'mac_ios_remote_https',
]);

export const HostTopologyContinuitySchema = z.object({
  continuityId: z.string().min(4).max(128),
  tenantId: TenantIdSchema,
  topology: HostTopologyKindSchema,
  activeHostId: z.string().min(2).max(128),
  failoverHostId: z.string().min(2).max(128).nullable(),
  stateDigestSha256: Sha256HexSchema,
  continuityVerified: z.boolean(),
  checkedAt: IsoTimestampSchema,
});

export type HostTopologyContinuity = z.infer<
  typeof HostTopologyContinuitySchema
>;

export const DstTransitionKindSchema = z.enum([
  'none',
  'spring_forward_gap',
  'fall_back_repeat',
]);

export const DstSafeMissedRunCheckpointSchema = z
  .object({
    checkpointId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    jobId: z.string().min(3).max(128),
    originalRunId: z.string().min(4).max(128),
    timezone: z.string().min(3).max(64),
    scheduledLocalWallClock: z.string().min(10).max(64),
    dstTransitionKind: DstTransitionKindSchema,
    utcExecutionTimestamp: IsoTimestampSchema.nullable(),
    singleRunOnly: z.literal(true),
    executionCount: z.number().int().min(0).max(1),
    unknownStateCheckMode: z.literal('original_run_id_only'),
    recoveryOutcome: z.enum([
      'executed_once',
      'skipped_dst_gap_empty_utc',
      'deduped_fall_back_once',
      'checked_original_id_pending',
    ]),
    updatedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.dstTransitionKind === 'spring_forward_gap') {
      if (val.utcExecutionTimestamp !== null || val.executionCount !== 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['utcExecutionTimestamp'],
          message:
            'DST spring-forward gap must leave utcExecutionTimestamp null and executionCount 0 (US-160)',
        });
      }
      if (val.recoveryOutcome !== 'skipped_dst_gap_empty_utc') {
        ctx.addIssue({
          code: 'custom',
          path: ['recoveryOutcome'],
          message:
            'DST spring-forward gap must record recoveryOutcome skipped_dst_gap_empty_utc',
        });
      }
    }
    if (val.dstTransitionKind === 'fall_back_repeat' && val.executionCount > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['executionCount'],
        message: 'DST fall-back repeat must execute at most once (US-160)',
      });
    }
  });

export type DstSafeMissedRunCheckpoint = z.infer<
  typeof DstSafeMissedRunCheckpointSchema
>;

// ---------------------------------------------------------------------------
// D3a (US-158): Personal Automation Draft/Preview/Activate Separation
// ---------------------------------------------------------------------------

export const PersonalAutomationStageSchema = z.enum([
  'draft',
  'previewed',
  'active',
  'paused',
]);

export const PersonalAutomationRuleSchema = z
  .object({
    automationId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    ownerActorId: ActorIdSchema,
    title: z.string().min(1).max(240),
    lifecycleStage: PersonalAutomationStageSchema,
    targetActionKind: z.literal('internal_todo_only'),
    externalSendBlocked: z.literal(true),
    triggerSpec: z.string().min(1).max(512),
    previewSummary: z.string().min(1).max(2000).nullable(),
    previewedAt: IsoTimestampSchema.nullable(),
    activatedAt: IsoTimestampSchema.nullable(),
    createdAt: IsoTimestampSchema,
    updatedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.lifecycleStage === 'previewed' && !val.previewedAt) {
      ctx.addIssue({
        code: 'custom',
        path: ['previewedAt'],
        message: 'previewed stage requires previewedAt timestamp (US-158)',
      });
    }
    if (val.lifecycleStage === 'active') {
      if (!val.previewedAt || !val.activatedAt) {
        ctx.addIssue({
          code: 'custom',
          path: ['activatedAt'],
          message:
            'active automation requires explicit previewedAt and activatedAt (US-158)',
        });
      } else if (Date.parse(val.activatedAt) < Date.parse(val.previewedAt)) {
        ctx.addIssue({
          code: 'custom',
          path: ['activatedAt'],
          message: 'activatedAt must be >= previewedAt',
        });
      }
    }
  });

export type PersonalAutomationRule = z.infer<
  typeof PersonalAutomationRuleSchema
>;
