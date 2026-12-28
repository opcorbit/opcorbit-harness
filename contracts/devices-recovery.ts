import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  SessionIdSchema,
  TenantIdSchema,
} from './identity';

/**
 * Wave 2 Dual-Device Trust (F06), Concurrent Review Conflict (F08),
 * Isolated Recovery & Out-of-Snapshot recoveryId (US-048, US-106),
 * and M4/M5 Acceptance Verification Matrix (US-049) Contracts.
 */

export const DeviceTrustIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^devt_[a-z0-9_-]+$/);

export const DeviceKindSchema = z.enum([
  'mac_web',
  'iphone_safari',
  'desktop_tauri',
  'mobile_rn',
]);

/**
 * F06 / US-045: Controlled device trust session.
 * - Requires HTTPS transport for remote/LAN non-loopback origins.
 * - Independent identity binding per device.
 * - Unbind immediately revokes device, bumps controlEpoch, clears screen/cache,
 *   and rejects old-device deep-links, cached summaries, and stale counts.
 */
export const DeviceTrustSessionSchema = z
  .object({
    deviceTrustId: DeviceTrustIdSchema,
    tenantId: TenantIdSchema,
    actorId: ActorIdSchema,
    sessionId: SessionIdSchema,
    deviceId: z.string().min(4).max(128),
    deviceKind: DeviceKindSchema,
    deviceLabel: z.string().min(1).max(120),
    originUrl: z.string().url(),
    httpsRequiredForNonLoopback: z.literal(true),
    independentIdentityVerified: z.literal(true),
    trustStatus: z.enum(['trusted', 'unbound_revoked']),
    controlEpochAtBind: EpochSchema,
    controlEpochAtRevoke: EpochSchema.nullable(),
    deepLinksRejectedAfterUnbind: z.literal(true),
    clientCacheClearedOnUnbind: z.literal(true),
    boundAt: IsoTimestampSchema,
    unboundAt: IsoTimestampSchema.nullable(),
  })
  .superRefine((val, ctx) => {
    const parsedUrl = new URL(val.originUrl);
    const isLoopback =
      parsedUrl.hostname === '127.0.0.1' ||
      parsedUrl.hostname === 'localhost' ||
      parsedUrl.hostname === '::1';
    if (!isLoopback && parsedUrl.protocol !== 'https:') {
      ctx.addIssue({
        code: 'custom',
        path: ['originUrl'],
        message:
          'F06 requires HTTPS for all non-loopback controlled device trust origins',
      });
    }
    if (val.trustStatus === 'unbound_revoked') {
      if (!val.unboundAt || val.controlEpochAtRevoke === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['unboundAt'],
          message:
            'unbound_revoked device MUST record unboundAt and controlEpochAtRevoke',
        });
      } else if (val.controlEpochAtRevoke <= val.controlEpochAtBind) {
        ctx.addIssue({
          code: 'custom',
          path: ['controlEpochAtRevoke'],
          message:
            'Unbinding a device MUST strictly advance controlEpoch above controlEpochAtBind',
        });
      }
    }
  });

/**
 * F08 / US-044 / US-102: Concurrent dual-device review conflict contract.
 * Exactly one writer wins via If-Match + Idempotency-Key; the second device
 * receives deterministic 409/412 conflict without silently overwriting the winner.
 */
export const DualDeviceReviewConflictSchema = z
  .object({
    resourceType: z.enum(['release', 'deliverable_draft', 'work_item']),
    resourceId: z.string().min(4).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    winnerDeviceId: z.string().min(4).max(128),
    loserDeviceId: z.string().min(4).max(128),
    expectedIfMatchVersion: z.number().int().positive(),
    committedNewVersion: z.number().int().positive(),
    loserHttpStatus: z.union([z.literal(409), z.literal(412)]),
    silentOverwritePrevented: z.literal(true),
    detectedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.winnerDeviceId === val.loserDeviceId) {
      ctx.addIssue({
        code: 'custom',
        path: ['loserDeviceId'],
        message: 'Dual-device conflict requires two distinct deviceIds',
      });
    }
    if (val.committedNewVersion <= val.expectedIfMatchVersion) {
      ctx.addIssue({
        code: 'custom',
        path: ['committedNewVersion'],
        message: 'committedNewVersion must strictly advance past expectedIfMatchVersion',
      });
    }
  });

/**
 * US-048 / US-106: Clean isolated DB restore + out-of-snapshot recoveryId.
 * Rejects stale lease resurrection and re-issued tickets for pending/unknown/manual_closed ops.
 */
export const IsolatedRecoveryVerificationSchema = z
  .object({
    recoveryId: z.string().min(8).max(128),
    snapshotRecoveryId: z.string().min(8).max(128),
    restoredDatabaseName: z.string().min(3).max(128),
    productionDatabaseUntouched: z.literal(true),
    staleLeaseResurrectionRejected: z.literal(true),
    staleFenceRejectedCount: z.number().int().nonnegative(),
    excludedPendingOrUnknownOpsCount: z.number().int().nonnegative(),
    excludedManualClosedOpsCount: z.number().int().nonnegative(),
    verifiedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.recoveryId === val.snapshotRecoveryId) {
      ctx.addIssue({
        code: 'custom',
        path: ['recoveryId'],
        message:
          'Out-of-snapshot recoveryId MUST strictly differ from snapshotRecoveryId to fence stale leases',
      });
    }
  });

/**
 * US-049: Final M4/M5 verification summary matrix contract.
 */
export const VerificationGateSummarySchema = z.object({
  milestone: z.enum(['M4', 'M5a', 'M5b']),
  totalMainnetStories: z.literal(102),
  verifiedMainnetStories: z.number().int().min(0).max(102),
  totalTrackedStories: z.literal(164),
  verifiedTotalStories: z.number().int().min(0).max(164),
  g01SandboxEscapes: z.literal(0),
  g02BlockRatePercent: z.literal(100),
  c01T0ToT1P95Ms: z.number().nonnegative().max(100),
  gitleaksFindings: z.literal(0),
  dualDeviceMacAndIosVerified: z.boolean(),
  generatedAt: IsoTimestampSchema,
});

export type DeviceTrustSession = z.infer<typeof DeviceTrustSessionSchema>;
export type DualDeviceReviewConflict = z.infer<
  typeof DualDeviceReviewConflictSchema
>;
export type IsolatedRecoveryVerification = z.infer<
  typeof IsolatedRecoveryVerificationSchema
>;
export type VerificationGateSummary = z.infer<
  typeof VerificationGateSummarySchema
>;
