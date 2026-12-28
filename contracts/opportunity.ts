import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';

export const OpportunityIdSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/);

export const EvidenceCitationSchema = z.object({
  evidenceId: z.string().min(3).max(64),
  sourceTitle: z.string().min(1).max(200),
  evidenceVersion: z.number().int().positive(),
  excerpt: z.string().min(1).max(2000),
  digest: Sha256HexSchema,
  observedDate: z.string().min(8).max(32),
  expired: z.boolean(),
});

export const EvidenceConflictSchema = z.object({
  conflictId: z.string().min(3).max(64),
  topic: z.string().min(1).max(160),
  claimA: z.string().min(1).max(500),
  claimB: z.string().min(1).max(500),
  evidenceIds: z.array(z.string().min(3)).min(2),
});

export const MissingEvidenceItemSchema = z.object({
  itemKey: z.string().min(2).max(64),
  description: z.string().min(1).max(300),
  blocksStage04Release: z.boolean(),
});

/**
 * 03 Opportunity Verification output (US-026..031, #02, #03).
 * Source ledger stays strictly read-only; never infers unverified deals,
 * customer device receipt, or throughput/concurrency guarantees.
 */
export const OpportunityVerificationResultSchema = z.object({
  opportunityId: OpportunityIdSchema,
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  version: z.number().int().positive(),
  sourceLedgerReadOnly: z.literal(true),
  buyerDecisionMakerVerified: z.boolean(),
  facts: z.array(
    z.object({
      factId: z.string().min(2).max(64),
      statement: z.string().min(1).max(500),
      evidenceIds: z.array(z.string().min(3)).min(1),
      category: z.enum([
        'verified_fact',
        'internal_test_device_only',
        'historical_record',
      ]),
    }),
  ),
  conflicts: z.array(EvidenceConflictSchema),
  missingEvidence: z.array(MissingEvidenceItemSchema),
  nextSteps: z.array(z.string().min(1).max(300)).min(1),
  prohibitedClaimsChecked: z.object({
    noUnverifiedMeetingOrContractClaim: z.literal(true),
    noUnverifiedCustomerReceiptClaim: z.literal(true),
    noUnverifiedCapacityPromise: z.literal(true),
  }),
  verifiedAt: IsoTimestampSchema,
});

/**
 * G05 Dual-Answer Ground Truth #1: Backend Full Invalidation (US-038).
 * Tracks ALL invalidated dependent artifacts & releases regardless of caller visibility.
 */
export const BackendFullInvalidationRecordSchema = z.object({
  invalidationId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  opportunityId: OpportunityIdSchema,
  triggerReason: z.enum([
    'evidence_revised',
    'release_revoked',
    'policy_epoch_bumped',
  ]),
  previousEvidenceVersion: z.number().int().positive(),
  newEvidenceVersion: z.number().int().positive(),
  newPolicyEpoch: EpochSchema,
  allInvalidatedReleaseIds: z.array(z.string().min(3)),
  allInvalidatedArtifactIds: z.array(z.string().min(3)),
  allInvalidatedApprovalIds: z.array(z.string().min(3)),
  unaffectedOpportunityIds: z.array(OpportunityIdSchema),
  committedAt: IsoTimestampSchema,
});

/**
 * G05 Dual-Answer Ground Truth #2: Frontend Authorized Projection (US-038).
 * Strictly omits hidden dependent identifiers, hidden counts, and cross-opportunity metadata.
 */
export const FrontendAuthorizedProjectionSchema = z
  .object({
    viewerActorId: ActorIdSchema,
    tenantId: TenantIdSchema,
    opportunityId: OpportunityIdSchema,
    evidenceVersion: z.number().int().positive(),
    policyEpoch: EpochSchema,
    authorizedInvalidatedReleaseIds: z.array(z.string().min(3)),
    authorizedInvalidatedArtifactIds: z.array(z.string().min(3)),
    authorizedVisibleInvalidatedCount: z.number().int().nonnegative(),
    blockedActions: z.array(z.string().min(1)),
    nextRecommendedAction: z.string().min(1).max(300),
    hiddenDependencyMetadataPresent: z.literal(false),
  })
  .strict()
  .superRefine((val, ctx) => {
    const expected =
      val.authorizedInvalidatedReleaseIds.length +
      val.authorizedInvalidatedArtifactIds.length;
    if (val.authorizedVisibleInvalidatedCount !== expected) {
      ctx.addIssue({
        code: 'custom',
        path: ['authorizedVisibleInvalidatedCount'],
        message:
          'Visible count must exactly match authorized projected items (never include hidden items)',
      });
    }
  });

/**
 * P0-10 / P08 L0 Deterministic SQL Fast-Path record.
 * Enforces H_hit << H; any elapsedMs > hitCapMs is forcibly classified as miss_capped_to_H.
 */
export const L0FastPathResultSchema = z
  .object({
    taskId: z.string().min(3).max(128),
    opportunityId: OpportunityIdSchema,
    hardCapMs: z.number().positive(),
    hitCapMs: z.number().positive(),
    rawElapsedMs: z.number().nonnegative(),
    p08FastestEquivalentSqlMs: z.number().positive(),
    classification: z.enum(['hit', 'miss_capped_to_H']),
    effectiveElapsedMs: z.number().nonnegative(),
    workerStreamSerialized: z.literal(true),
    eventLoopDelayP99Ms: z.number().nonnegative(),
  })
  .superRefine((val, ctx) => {
    if (!(val.hitCapMs < val.hardCapMs)) {
      ctx.addIssue({
        code: 'custom',
        path: ['hitCapMs'],
        message: 'L0 hitCapMs (H_hit) must be strictly less than hardCapMs (H)',
      });
    }
    if (val.rawElapsedMs > val.hitCapMs) {
      if (val.classification !== 'miss_capped_to_H') {
        ctx.addIssue({
          code: 'custom',
          path: ['classification'],
          message:
            'L0 runs exceeding H_hit must be forcibly classified as miss_capped_to_H',
        });
      }
      if (val.effectiveElapsedMs !== val.hardCapMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['effectiveElapsedMs'],
          message:
            'L0 overflow misses must report effectiveElapsedMs === hardCapMs (H)',
        });
      }
    } else if (val.classification === 'hit') {
      if (val.effectiveElapsedMs !== val.rawElapsedMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['effectiveElapsedMs'],
          message: 'L0 hit effectiveElapsedMs must equal rawElapsedMs',
        });
      }
    }
  });

export type OpportunityVerificationResult = z.infer<
  typeof OpportunityVerificationResultSchema
>;
export type BackendFullInvalidationRecord = z.infer<
  typeof BackendFullInvalidationRecordSchema
>;
export type FrontendAuthorizedProjection = z.infer<
  typeof FrontendAuthorizedProjectionSchema
>;
export type L0FastPathResult = z.infer<typeof L0FastPathResultSchema>;
