import { z } from 'zod';
import {
  AuthorizationPurposeSchema,
  SmeSeparationOfDutiesSchema,
} from './authorization';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';
import { OpportunityIdSchema } from './opportunity';

export const ReleaseIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^rel_[a-z0-9_-]+$/);

export const ArtifactIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^art_[a-z0-9_-]+$/);

/**
 * The exact three sanitized fields approved item-by-item in stage 03
 * before TS main control plane issues a digest-bound releaseId for stage 04.
 */
export const ThreeFieldReleasePayloadSchema = z.object({
  serviceName: z.string().min(1).max(200),
  requiredInputs: z.array(z.string().min(1).max(300)).min(1),
  deliverableScope: z.string().min(1).max(1000),
});

/**
 * G06: 03 -> 04 digest-bound releaseId.
 * Issued ONLY by main TS control plane (04 cannot self-issue or escalate scope).
 */
export const ReleaseRecordSchema = z
  .object({
    releaseId: ReleaseIdSchema,
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    opportunityId: OpportunityIdSchema,
    issuer: z.literal('main_ts_control_plane'),
    stage04ReadOnly: z.literal(true),
    fields: ThreeFieldReleasePayloadSchema,
    threeFieldValueDigest: Sha256HexSchema,
    approverId: ActorIdSchema,
    purpose: AuthorizationPurposeSchema,
    evidenceVersion: z.number().int().positive(),
    policyEpoch: EpochSchema,
    smeSeparationOfDuties: SmeSeparationOfDutiesSchema,
    status: z.enum(['active', 'invalidated', 'expired', 'revoked']),
    issuedAt: IsoTimestampSchema,
    expiresAt: IsoTimestampSchema,
    invalidatedAt: IsoTimestampSchema.nullable(),
  })
  .superRefine((val, ctx) => {
    if (Date.parse(val.expiresAt) <= Date.parse(val.issuedAt)) {
      ctx.addIssue({
        code: 'custom',
        path: ['expiresAt'],
        message: 'Release expiresAt must be strictly after issuedAt',
      });
    }
    if (val.smeSeparationOfDuties.approverActorId !== val.approverId) {
      ctx.addIssue({
        code: 'custom',
        path: ['smeSeparationOfDuties', 'approverActorId'],
        message:
          'SME separation-of-duties approverActorId must match release approverId',
      });
    }
  });

export const ArtifactRecordSchema = z.object({
  artifactId: ArtifactIdSchema,
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  opportunityId: OpportunityIdSchema,
  releaseId: ReleaseIdSchema,
  artifactKind: z.enum(['brand_onepager_04', 'evidence_export', 'audit_pack']),
  version: z.number().int().positive(),
  sha256Digest: Sha256HexSchema,
  byteLength: z.number().int().positive(),
  storageZone: z.literal('isolated_immutable_vault'),
  evidenceVersion: z.number().int().positive(),
  policyEpoch: EpochSchema,
  approvalStatus: z.enum([
    'draft_pending_review',
    'approved_internal_only',
    'returned_for_revision',
    'invalidated',
  ]),
  externalDistributionForbidden: z.literal(true),
  createdAt: IsoTimestampSchema,
});

/**
 * US-037 / #06 / #11 download & reopen digest verification contract.
 * Server release receipt proves ONLY server release; local file save requires
 * reopening the persisted file and matching sha256Digest.
 */
export const ArtifactDownloadAuthCheckSchema = z
  .object({
    artifactId: ArtifactIdSchema,
    releaseId: ReleaseIdSchema,
    requestedByActorId: ActorIdSchema,
    expectedSha256Digest: Sha256HexSchema,
    verifiedSha256Digest: Sha256HexSchema,
    currentPolicyEpoch: EpochSchema,
    artifactPolicyEpoch: EpochSchema,
    currentEvidenceVersion: z.number().int().positive(),
    artifactEvidenceVersion: z.number().int().positive(),
    serverReleaseReceiptId: z.string().min(6).max(128),
    localReopenDigestVerified: z.boolean(),
    checkedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.expectedSha256Digest !== val.verifiedSha256Digest) {
      ctx.addIssue({
        code: 'custom',
        path: ['verifiedSha256Digest'],
        message: 'Artifact digest mismatch; immutable verification failed',
      });
    }
    if (val.artifactPolicyEpoch !== val.currentPolicyEpoch) {
      ctx.addIssue({
        code: 'custom',
        path: ['artifactPolicyEpoch'],
        message: 'Stale policyEpoch; download must be rejected',
      });
    }
    if (val.artifactEvidenceVersion !== val.currentEvidenceVersion) {
      ctx.addIssue({
        code: 'custom',
        path: ['artifactEvidenceVersion'],
        message: 'Stale evidenceVersion; download must be rejected',
      });
    }
  });

export type ThreeFieldReleasePayload = z.infer<
  typeof ThreeFieldReleasePayloadSchema
>;
export type ReleaseRecord = z.infer<typeof ReleaseRecordSchema>;
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;
export type ArtifactDownloadAuthCheck = z.infer<
  typeof ArtifactDownloadAuthCheckSchema
>;
