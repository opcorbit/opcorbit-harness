import { z } from 'zod';

/**
 * Mandatory verbatim UI banner & audit notice for the 2026-12-27
 * BYOS Internal Self-Use First Mode mandate.
 */
export const INTERNAL_SELF_USE_NOTICE =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）' as const;

export const TenantIdSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/);

export const ProjectIdSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/);

export const ActorIdSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/);

export const SessionIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);

export const EpochSchema = z.number().int().nonnegative();

export const IsoTimestampSchema = z.iso.datetime();

export const Sha256HexSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, 'Must be a lowercase 64-char SHA-256 hex digest');

export const ActorRoleSchema = z.enum([
  'sme_owner',
  'opportunity_approver',
  'deliverable_reviewer',
  'operator',
  'auditor_readonly',
]);

export const ExecutionModeSchema = z.enum([
  'byok',
  'n1x_vllm',
  'byos_internal_self_use',
]);

export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const ByosClientKindSchema = z.enum(['agy', 'codex']);

export const ExecutionModePolicySchema = z
  .object({
    executionMode: ExecutionModeSchema,
    byosClient: ByosClientKindSchema.optional(),
    internalSelfUseNotice: z.string().nullable(),
    retryInterceptionSupported: z.boolean(),
    rawProviderCaptureRequired: z.boolean(),
    externalCustomerDeliveryBlocked: z.boolean(),
    explicitReauthRequiredOnSwitch: z.literal(true),
    silentFallbackForbidden: z.literal(true),
  })
  .superRefine((val, ctx) => {
    if (val.executionMode === 'byos_internal_self_use') {
      if (val.internalSelfUseNotice !== INTERNAL_SELF_USE_NOTICE) {
        ctx.addIssue({
          code: 'custom',
          path: ['internalSelfUseNotice'],
          message:
            'byos_internal_self_use requires the exact verbatim INTERNAL_SELF_USE_NOTICE',
        });
      }
      if (val.retryInterceptionSupported !== false) {
        ctx.addIssue({
          code: 'custom',
          path: ['retryInterceptionSupported'],
          message:
            'byos_internal_self_use must explicitly mark retryInterceptionSupported=false until verified',
        });
      }
      if (val.externalCustomerDeliveryBlocked !== true) {
        ctx.addIssue({
          code: 'custom',
          path: ['externalCustomerDeliveryBlocked'],
          message:
            'byos_internal_self_use must hard-block external customer delivery',
        });
      }
      if (!val.byosClient) {
        ctx.addIssue({
          code: 'custom',
          path: ['byosClient'],
          message: 'byos_internal_self_use must specify agy or codex client',
        });
      }
    } else {
      if (val.rawProviderCaptureRequired !== true) {
        ctx.addIssue({
          code: 'custom',
          path: ['rawProviderCaptureRequired'],
          message:
            'Formal byok and n1x_vllm channels must never degrade raw provider capture',
        });
      }
      if (val.retryInterceptionSupported !== true) {
        ctx.addIssue({
          code: 'custom',
          path: ['retryInterceptionSupported'],
          message:
            'Formal byok and n1x_vllm channels must preserve per-call interception',
        });
      }
      if (val.externalCustomerDeliveryBlocked !== false) {
        ctx.addIssue({
          code: 'custom',
          path: ['externalCustomerDeliveryBlocked'],
          message:
            'Formal byok and n1x_vllm channels remain eligible for external delivery once gated',
        });
      }
    }
  });

export const TenantSchema = z.object({
  tenantId: TenantIdSchema,
  displayName: z.string().min(1).max(120),
  smeSinglePersonModeEnabled: z.boolean().default(false),
  defaultExecutionMode: ExecutionModeSchema,
  createdAt: IsoTimestampSchema,
});

export const ActorSchema = z.object({
  actorId: ActorIdSchema,
  tenantId: TenantIdSchema,
  displayName: z.string().min(1).max(120),
  role: ActorRoleSchema,
  allowedProjectIds: z.array(ProjectIdSchema),
  active: z.boolean(),
});

export const SessionSchema = z.object({
  sessionId: SessionIdSchema,
  tenantId: TenantIdSchema,
  actorId: ActorIdSchema,
  deviceId: z.string().min(3).max(128),
  deviceType: z.enum(['mac_web', 'iphone_safari', 'desktop_tauri', 'mobile_rn']),
  policyEpoch: EpochSchema,
  controlEpoch: EpochSchema,
  executionMode: ExecutionModeSchema,
  issuedAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema,
  revokedAt: IsoTimestampSchema.nullable(),
});

export const ExecutionAuditMetadataSchema = z
  .object({
    auditEventId: z.string().min(6).max(128),
    tenantId: TenantIdSchema,
    actorId: ActorIdSchema,
    executionMode: ExecutionModeSchema,
    internalSelfUseNotice: z.string().nullable(),
    retryInterceptionSupported: z.boolean(),
    externalCustomerDeliveryBlocked: z.boolean(),
    policyEpoch: EpochSchema,
    controlEpoch: EpochSchema,
    recordedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.executionMode === 'byos_internal_self_use') {
      if (val.internalSelfUseNotice !== INTERNAL_SELF_USE_NOTICE) {
        ctx.addIssue({
          code: 'custom',
          path: ['internalSelfUseNotice'],
          message:
            'Audit log under byos_internal_self_use must persist verbatim INTERNAL_SELF_USE_NOTICE',
        });
      }
      if (val.retryInterceptionSupported) {
        ctx.addIssue({
          code: 'custom',
          path: ['retryInterceptionSupported'],
          message:
            'Audit log under byos_internal_self_use cannot claim retryInterceptionSupported=true',
        });
      }
      if (val.externalCustomerDeliveryBlocked !== true) {
        ctx.addIssue({
          code: 'custom',
          path: ['externalCustomerDeliveryBlocked'],
          message:
            'Audit log under byos_internal_self_use must persist externalCustomerDeliveryBlocked=true',
        });
      }
    }
  });

export type Tenant = z.infer<typeof TenantSchema>;
export type Actor = z.infer<typeof ActorSchema>;
export type Session = z.infer<typeof SessionSchema>;
export type ExecutionModePolicy = z.infer<typeof ExecutionModePolicySchema>;
export type ExecutionAuditMetadata = z.infer<typeof ExecutionAuditMetadataSchema>;
