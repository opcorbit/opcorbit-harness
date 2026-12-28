import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  TenantIdSchema,
} from './identity';

export const AuthorizationPurposeSchema = z.enum([
  'opportunity_verify_03',
  'release_issue_03_to_04',
  'brand_onepager_04',
  'deliverable_review',
  'deliverable_download',
  'workboard_branch_run',
  'cross_tool_handoff',
  'daily_check_readonly',
  'incident_triage_readonly',
]);

export const AuthorizationDestinationSchema = z.enum([
  'internal_workspace_only',
  'stage_04_readonly_release',
  'authorized_local_save',
  'manual_handoff_draft',
]);

/**
 * Every delegation computes strict intersection across tenant, project,
 * opportunity, fields, purpose, destination, and deadline.
 * Bots NEVER inherit creator privileges.
 */
export const AuthorizationGrantSchema = z.object({
  grantId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  opportunityId: z.string().min(3).max(64).nullable(),
  granteeActorId: ActorIdSchema,
  granterActorId: ActorIdSchema,
  botInstanceId: z.string().min(3).max(64).nullable(),
  allowedFields: z.array(z.string().min(1).max(64)).min(1),
  purpose: AuthorizationPurposeSchema,
  destination: AuthorizationDestinationSchema,
  policyEpoch: EpochSchema,
  controlEpoch: EpochSchema,
  inheritsCreatorPrivileges: z.literal(false),
  issuedAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema,
  revokedAt: IsoTimestampSchema.nullable(),
});

/**
 * Partitioned SharedArrayBuffer/Atomics slot key for out-of-event-loop C01 revocation.
 * Format: "<tenantId>:<opportunityId|*>".
 */
export const ControlEpochPartitionKeySchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]*:(\*|[a-z0-9][a-z0-9_-]*)$/,
    'Partition key must follow "<tenantId>:<opportunityId|*>"',
  );

export const ControlRevocationReasonSchema = z.enum([
  'user_stop_or_plan_only',
  'evidence_revised_invalidation',
  'device_unbound_or_lost',
  'grant_revoked',
  'bot_paused',
  'control_heartbeat_expired',
]);

export const ControlRevocationCommandSchema = z.object({
  commandId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  opportunityId: z.string().min(3).max(64).nullable(),
  partitionKey: ControlEpochPartitionKeySchema,
  actorId: ActorIdSchema,
  reason: ControlRevocationReasonSchema,
  tightenOnly: z.literal(true),
  requestedAt: IsoTimestampSchema,
});

export const ControlHeartbeatSchema = z.object({
  controlWorkerPid: z.number().int().positive(),
  lastHeartbeatAtMs: z.number().int().nonnegative(),
  maxHeartbeatAgeMs: z.number().int().positive().max(1000),
  failClosedOnExpiry: z.literal(true),
});

/**
 * G06 SME Separation of Duties:
 * - Default: approverActorId !== reviewerActorId (two distinct people).
 * - Explicit SME single-person mode: allowed ONLY when smeSinglePersonMode=true,
 *   selfReviewMarker=true, singlePersonModeOptInAt is set, and two independent
 *   sequential confirmations occurred (confirmationStage1At < confirmationStage2At).
 */
export const SmeSeparationOfDutiesSchema = z
  .object({
    approverActorId: ActorIdSchema,
    reviewerActorId: ActorIdSchema,
    smeSinglePersonMode: z.boolean(),
    selfReviewMarker: z.boolean(),
    singlePersonModeOptInAt: IsoTimestampSchema.nullable(),
    confirmationStage1At: IsoTimestampSchema,
    confirmationStage2At: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    const t1 = Date.parse(val.confirmationStage1At);
    const t2 = Date.parse(val.confirmationStage2At);
    if (!(t2 > t1)) {
      ctx.addIssue({
        code: 'custom',
        path: ['confirmationStage2At'],
        message:
          'Two independent sequential confirmations are mandatory (stage 2 must strictly follow stage 1)',
      });
    }
    const samePerson = val.approverActorId === val.reviewerActorId;
    if (samePerson || val.smeSinglePersonMode) {
      if (!val.smeSinglePersonMode) {
        ctx.addIssue({
          code: 'custom',
          path: ['reviewerActorId'],
          message:
            'Default SME separation of duties forbids approver and reviewer being the same actor',
        });
      }
      if (!val.selfReviewMarker) {
        ctx.addIssue({
          code: 'custom',
          path: ['selfReviewMarker'],
          message:
            'SME single-person mode MUST record explicit selfReviewMarker=true',
        });
      }
      if (!val.singlePersonModeOptInAt) {
        ctx.addIssue({
          code: 'custom',
          path: ['singlePersonModeOptInAt'],
          message:
            'SME single-person mode requires explicit singlePersonModeOptInAt timestamp',
        });
      }
    } else if (val.selfReviewMarker) {
      ctx.addIssue({
        code: 'custom',
        path: ['selfReviewMarker'],
        message: 'Two-person approval should not set selfReviewMarker=true',
      });
    }
  });

export type AuthorizationGrant = z.infer<typeof AuthorizationGrantSchema>;
export type ControlRevocationCommand = z.infer<
  typeof ControlRevocationCommandSchema
>;
export type ControlHeartbeat = z.infer<typeof ControlHeartbeatSchema>;
export type SmeSeparationOfDuties = z.infer<typeof SmeSeparationOfDutiesSchema>;
