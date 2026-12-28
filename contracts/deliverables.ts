import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';
import { OpportunityIdSchema } from './opportunity';
import {
  ArtifactIdSchema,
  ReleaseIdSchema,
  ThreeFieldReleasePayloadSchema,
} from './releases';

/**
 * Wave 2 Stage 04 Brand One-Pager Deliverables & Reopen Verification Contracts:
 * Covers US-018, US-026..030, US-032..039, US-108..109, and #11 (strict releaseId-only input).
 */

export const DeliverableDraftIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^drf_[a-z0-9_-]+$/);

export const DeliverableStatusSchema = z.enum([
  'draft_rendering',
  'draft_pending_review',
  'returned_for_revision',
  'approved_internal_only',
  'invalidated',
]);

/**
 * #11 / US-033: Stage 04 brand one-pager rendering context MUST accept ONLY
 * a digest-bound `releaseId` + its approved 3 fields, strictly banning raw 03
 * opportunity source records, raw evidence excerpts, or unapproved quotes.
 */
export const Stage04ControlledRenderInputSchema = z.object({
  draftId: DeliverableDraftIdSchema,
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  opportunityId: OpportunityIdSchema,
  releaseId: ReleaseIdSchema,
  threeFieldValueDigest: Sha256HexSchema,
  approvedFields: ThreeFieldReleasePayloadSchema,
  evidenceVersion: z.number().int().positive(),
  policyEpoch: EpochSchema,
  rawOpportunitySourceAttached: z.literal(false),
  rawEvidenceExcerptsAttached: z.literal(false),
  stage04ReadOnlyBoundary: z.literal(true),
  requestedByActorId: ActorIdSchema,
  requestedAt: IsoTimestampSchema,
});

export const BrandOnePagerSectionSchema = z.object({
  sectionKey: z.enum([
    'service_overview',
    'required_inputs_checklist',
    'deliverable_scope_boundary',
    'internal_review_watermark',
  ]),
  heading: z.string().min(1).max(160),
  bodyMarkdown: z.string().min(1).max(10_000),
});

export const DeliverableDraftRecordSchema = z.object({
  draftId: DeliverableDraftIdSchema,
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  opportunityId: OpportunityIdSchema,
  releaseId: ReleaseIdSchema,
  artifactId: ArtifactIdSchema.nullable(),
  version: z.number().int().positive(),
  status: DeliverableStatusSchema,
  title: z.string().min(1).max(200),
  sections: z.array(BrandOnePagerSectionSchema).min(1),
  renderedSha256: Sha256HexSchema,
  evidenceVersion: z.number().int().positive(),
  policyEpoch: EpochSchema,
  externalDistributionForbidden: z.literal(true),
  returnReason: z.string().max(1000).nullable(),
  reviewerActorId: ActorIdSchema.nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});

/**
 * US-035 / US-036: Return deliverable for revision & force re-sign after changes.
 */
export const DeliverableReturnForRevisionSchema = z.object({
  draftId: DeliverableDraftIdSchema,
  releaseId: ReleaseIdSchema,
  reviewerActorId: ActorIdSchema,
  returnReason: z.string().min(4).max(1000),
  requiredChanges: z.array(z.string().min(2).max(300)).min(1),
  invalidatesPriorApproval: z.literal(true),
  requiresFreshResign: z.literal(true),
  ifMatchVersion: z.number().int().positive(),
  returnedAt: IsoTimestampSchema,
});

/**
 * US-037 / #06 / #11: Local reopen SHA-256 verification separating server release
 * receipt from actual local file reopen digest proof.
 */
export const LocalFileReopenVerificationSchema = z
  .object({
    artifactId: ArtifactIdSchema,
    releaseId: ReleaseIdSchema,
    serverReleaseReceiptId: z.string().min(6).max(128),
    serverReleasedSha256: Sha256HexSchema,
    reopenedLocalSha256: Sha256HexSchema,
    reopenedByteLength: z.number().int().positive(),
    serverReceiptOnlyDoesNotProveLocalSave: z.literal(true),
    verified: z.boolean(),
    verifiedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    const matches = val.serverReleasedSha256 === val.reopenedLocalSha256;
    if (val.verified && !matches) {
      ctx.addIssue({
        code: 'custom',
        path: ['verified'],
        message:
          'Cannot mark local reopen verification verified=true when SHA-256 digests mismatch',
      });
    }
    if (!val.verified && matches) {
      ctx.addIssue({
        code: 'custom',
        path: ['verified'],
        message: 'Matching SHA-256 digests must record verified=true',
      });
    }
  });

export type Stage04ControlledRenderInput = z.infer<
  typeof Stage04ControlledRenderInputSchema
>;
export type DeliverableDraftRecord = z.infer<
  typeof DeliverableDraftRecordSchema
>;
export type DeliverableReturnForRevision = z.infer<
  typeof DeliverableReturnForRevisionSchema
>;
export type LocalFileReopenVerification = z.infer<
  typeof LocalFileReopenVerificationSchema
>;
