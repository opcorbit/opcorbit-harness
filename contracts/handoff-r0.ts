import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  Sha256HexSchema,
  TenantIdSchema,
} from './identity';

export const HandoffIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^hof_[a-z0-9_-]+$/);

export const HandoffTargetKindSchema = z.enum([
  'in_product_thread',
  'manual_external_draft',
]);

export const HandoffTargetSchema = z.object({
  targetRoleLabel: z.string().min(1).max(80),
  targetKind: HandoffTargetKindSchema,
  targetThreadId: z.string().min(4).max(128),
  gateId: z.string().min(3).max(64),
  returnLocation: z.string().min(3).max(200),
  requiredReturnFields: z.array(z.string().min(1).max(64)).min(1),
});

/**
 * R0 Pre-Frozen Dual-Target Handoff (US-123, US-124, US-126, US-134, US-138, US-139).
 * Both UI & Architecture targets get distinct handoffIds atomically and must match
 * sourceVersion before unlocking downstream review.
 */
export const HandoffCreateSchema = z
  .object({
    handoffGroupId: z.string().min(6).max(128),
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    workItemId: z.string().min(4).max(64),
    sourceThreadId: z.string().min(4).max(128),
    sourceVersion: z.number().int().positive(),
    approvalVersion: z.number().int().positive(),
    policyEpoch: EpochSchema,
    sharedExcerptDigest: Sha256HexSchema,
    requestedByActorId: ActorIdSchema,
    targets: z.array(HandoffTargetSchema).min(1).max(2),
    createdAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    const threadIds = new Set<string>();
    for (const t of val.targets) {
      if (threadIds.has(t.targetThreadId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['targets'],
          message:
            'Dual-target handoff targets must point to distinct targetThreadIds',
        });
      }
      threadIds.add(t.targetThreadId);
    }
  });

export const HandoffReceiptSchema = z.object({
  receiptId: z.string().min(6).max(128),
  handoffId: HandoffIdSchema,
  targetThreadId: z.string().min(4).max(128),
  deliveryStatus: z.enum([
    'draft_only',
    'dispatched',
    'delivered',
    'acknowledged',
    'unknown_pending_recheck',
    'superseded_by_version_change',
  ]),
  sourceVersionAtDispatch: z.number().int().positive(),
  observedAt: IsoTimestampSchema,
});

export const HandoffReturnSchema = z
  .object({
    returnId: z.string().min(6).max(128),
    handoffId: HandoffIdSchema,
    gateId: z.string().min(3).max(64),
    targetThreadId: z.string().min(4).max(128),
    returnedForSourceVersion: z.number().int().positive(),
    currentSourceVersion: z.number().int().positive(),
    returnPayloadDigest: Sha256HexSchema,
    returnLocation: z.string().min(3).max(200),
    unlocksGate: z.boolean(),
    acceptedByActorId: ActorIdSchema.nullable(),
    returnedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.unlocksGate &&
      val.returnedForSourceVersion !== val.currentSourceVersion
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['unlocksGate'],
        message:
          'Stale handoff return (sourceVersion mismatch) cannot unlock target gate',
      });
    }
  });

/**
 * US-138 Source Mirror & Receipt Deduplication record:
 * 1 source order + N mirrors + 1 official receipt map to 1 canonical work item
 * without conflating same-title distinct IDs.
 */
export const SourceMirrorRecordSchema = z.object({
  mirrorId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  canonicalSourceId: z.string().min(4).max(128),
  sourceSystem: z.enum(['opcorbit_native', 'orca', 'agy', 'codex', 'grok_bot']),
  officialReceiptId: z.string().min(4).max(128).nullable(),
  dedupeKey: z.string().min(6).max(160),
  requestCountVerified: z.number().int().nonnegative().nullable(),
  costCentsVerified: z.number().int().nonnegative().nullable(),
  costStatus: z.enum(['verified', 'unknown']),
  capturedAt: IsoTimestampSchema,
});

export type HandoffTarget = z.infer<typeof HandoffTargetSchema>;
export type HandoffCreate = z.infer<typeof HandoffCreateSchema>;
export type HandoffReceipt = z.infer<typeof HandoffReceiptSchema>;
export type HandoffReturn = z.infer<typeof HandoffReturnSchema>;
export type SourceMirrorRecord = z.infer<typeof SourceMirrorRecordSchema>;
