import { z } from 'zod';
import {
  ActorIdSchema,
  ExecutionModeSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  TenantIdSchema,
} from './identity';

/**
 * Wave 2 Usage Metering, Source Mirror Dedup & Financial Reconciliation Contracts:
 * Covers US-025, US-059, US-063..068, US-103, US-105, US-123..124, US-126, US-134, US-138..139.
 */

export const ReconciliationEntryIdSchema = z
  .string()
  .min(6)
  .max(128)
  .regex(/^rec_[a-z0-9_-]+$/);

export const BillingSourceMirrorRecordSchema = z.object({
  mirrorKey: z.string().min(4).max(160),
  sourceSystem: z.enum([
    'byok_provider_bill',
    'n1x_vllm_telemetry',
    'byos_local_receipt',
    'official_receipt_ledger',
    'handoff_mirror',
  ]),
  logicalDelegationId: z.string().min(4).max(128),
  displayName: z.string().min(1).max(160),
  externalReceiptId: z.string().min(4).max(128).nullable(),
  amountCents: z.number().int().nonnegative().nullable(),
  refundCents: z.number().int().nonnegative().default(0),
  costKnown: z.boolean(),
  observedAt: IsoTimestampSchema,
});

/**
 * US-138 / US-139:
 * - Same logicalDelegationId across dual source mirrors + official receipt = EXACTLY 1 counted item.
 * - Same displayName with DISTINCT logicalDelegationId = MUST remain separate counted items.
 */
export const DedupedLogicalUsageItemSchema = z
  .object({
    entryId: ReconciliationEntryIdSchema,
    tenantId: TenantIdSchema,
    projectId: ProjectIdSchema,
    logicalDelegationId: z.string().min(4).max(128),
    displayName: z.string().min(1).max(160),
    executionMode: ExecutionModeSchema,
    mergedMirrorKeys: z.array(z.string().min(4).max(160)).min(1),
    officialReceiptId: z.string().min(4).max(128).nullable(),
    countedQuantity: z.literal(1),
    reservedCents: z.number().int().nonnegative(),
    actualPaidCents: z.number().int().nonnegative().nullable(),
    refundCents: z.number().int().nonnegative(),
    unknownCostUpperBoundCents: z.number().int().nonnegative().nullable(),
    coverageGapCents: z.number().int().nonnegative(),
    costClassification: z.enum([
      'settled_known',
      'refunded_known',
      'pending_remote_unknown',
      'manual_closed_unknown_pending_reconciliation',
      'reconciled_after_manual_close',
    ]),
    reconciledByActorId: ActorIdSchema.nullable(),
    reconciledAt: IsoTimestampSchema.nullable(),
  })
  .superRefine((val, ctx) => {
    const isUnknown =
      val.costClassification === 'pending_remote_unknown' ||
      val.costClassification === 'manual_closed_unknown_pending_reconciliation';
    if (isUnknown && val.actualPaidCents !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['actualPaidCents'],
        message:
          'Unknown-cost items MUST remain strictly separated from actualPaidCents until reconciled',
      });
    }
    if (isUnknown && val.unknownCostUpperBoundCents === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['unknownCostUpperBoundCents'],
        message:
          'Unknown-cost items MUST record an explicit unknownCostUpperBoundCents',
      });
    }
    if (!isUnknown && val.actualPaidCents === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['actualPaidCents'],
        message: 'Settled/reconciled items MUST record actualPaidCents',
      });
    }
  });

export const ReconciliationSummarySchema = z
  .object({
    tenantId: TenantIdSchema,
    periodLabel: z.string().min(4).max(64),
    rawMirrorRecordCount: z.number().int().nonnegative(),
    dedupedLogicalItemCount: z.number().int().nonnegative(),
    totalActualPaidCents: z.number().int().nonnegative(),
    totalRefundCents: z.number().int().nonnegative(),
    netKnownSpendCents: z.number().int(),
    totalCoverageGapCents: z.number().int().nonnegative(),
    unknownCostItemCount: z.number().int().nonnegative(),
    unknownCostUpperBoundTotalCents: z.number().int().nonnegative(),
    unknownStrictlySeparatedFromKnown: z.literal(true),
    sameNameDistinctIdPreserved: z.literal(true),
    generatedAt: IsoTimestampSchema,
  })
  .superRefine((val, ctx) => {
    if (val.netKnownSpendCents !== val.totalActualPaidCents - val.totalRefundCents) {
      ctx.addIssue({
        code: 'custom',
        path: ['netKnownSpendCents'],
        message:
          'netKnownSpendCents must equal totalActualPaidCents - totalRefundCents (never folding unknown upper bounds into known spend)',
      });
    }
    if (val.dedupedLogicalItemCount > val.rawMirrorRecordCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['dedupedLogicalItemCount'],
        message: 'dedupedLogicalItemCount cannot exceed rawMirrorRecordCount',
      });
    }
  });

export type BillingSourceMirrorRecord = z.infer<
  typeof BillingSourceMirrorRecordSchema
>;
export type DedupedLogicalUsageItem = z.infer<
  typeof DedupedLogicalUsageItemSchema
>;
export type ReconciliationSummary = z.infer<typeof ReconciliationSummarySchema>;
