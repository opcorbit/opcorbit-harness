import { createHash } from 'node:crypto';
import {
  DedupedLogicalUsageItemSchema,
  ReconciliationSummarySchema,
  type BillingSourceMirrorRecord,
  type DedupedLogicalUsageItem,
} from '@contracts/reconciliation';
import {
  ReconcileSourceMirrorsInputSchema,
  type K2QuotaLedgerSnapshotEntry,
  type PendingReviewMirrorItem,
  type ReconcileSourceMirrorsInput,
  type ReconcileSourceMirrorsResult,
  type ReconciliationLedgerDiff,
} from './types';

function deterministicId(prefix: string, seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}_${digest}`;
}

/**
 * US-138: Source Mirror & Receipt Deduplication / Reconciliation (Role K3).
 *
 * Core Invariants:
 * 1. Merges 1 source record + 2 mirror copies + 1 official receipt sharing the SAME
 *    `logicalDelegationId` into EXACTLY 1 `DedupedLogicalUsageItem` (`countedQuantity: 1`,
 *    `mergedMirrorKeys` containing all distinct mirror keys).
 * 2. NEVER merges records by `displayName` or timestamp: distinct `logicalDelegationId`s
 *    that share the exact same `displayName` are strictly preserved as separate counted items
 *    (`sameNameDistinctIdPreserved: true`).
 * 3. Strictly separates unknown-cost items from `actualPaidCents` and `netKnownSpendCents`
 *    (`unknownStrictlySeparatedFromKnown: true`).
 * 4. Produces read-only reconciliation diffs against K2's quota ledger snapshot and NEVER
 *    mutates K2's quota ledger (`quotaLedgerMutated: false`).
 */
export function reconcileSourceMirrors(
  rawInput: ReconcileSourceMirrorsInput,
): ReconcileSourceMirrorsResult {
  const input = ReconcileSourceMirrorsInputSchema.parse(rawInput);
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  const k2ByDelegation = new Map<string, K2QuotaLedgerSnapshotEntry>();
  for (const entry of input.quotaLedgerSnapshot) {
    k2ByDelegation.set(entry.logicalDelegationId, entry);
  }

  // Group strictly by logicalDelegationId (never by displayName!)
  const grouped = new Map<string, BillingSourceMirrorRecord[]>();
  const pendingReviewItems: PendingReviewMirrorItem[] = [];

  for (const record of input.records) {
    const bucket = grouped.get(record.logicalDelegationId) ?? [];
    bucket.push(record);
    grouped.set(record.logicalDelegationId, bucket);
  }

  const items: DedupedLogicalUsageItem[] = [];
  const reconciliationDiffs: ReconciliationLedgerDiff[] = [];

  const sortedDelegationIds = [...grouped.keys()].sort((a, b) =>
    a.localeCompare(b),
  );

  for (const logicalDelegationId of sortedDelegationIds) {
    const records = grouped.get(logicalDelegationId)!;
    // Deduplicate mirror keys deterministically
    const uniqueMirrorKeys = Array.from(
      new Set(records.map((r) => r.mirrorKey)),
    ).sort((a, b) => a.localeCompare(b));

    // Check for conflicting official receipt IDs on the same logical delegation
    const distinctOfficialReceipts = Array.from(
      new Set(
        records
          .filter(
            (r) =>
              r.externalReceiptId !== null &&
              (r.sourceSystem === 'official_receipt_ledger' ||
                r.sourceSystem === 'byok_provider_bill' ||
                r.sourceSystem === 'n1x_vllm_telemetry'),
          )
          .map((r) => r.externalReceiptId as string),
      ),
    ).sort((a, b) => a.localeCompare(b));

    if (distinctOfficialReceipts.length > 1) {
      pendingReviewItems.push({
        mirrorKey: uniqueMirrorKeys[0] ?? logicalDelegationId,
        logicalDelegationId,
        displayName: records[0]?.displayName ?? logicalDelegationId,
        reason: `同一 logicalDelegationId 存在多个不同官方回执号 (${distinctOfficialReceipts.join(', ')})，已标待核`,
      });
    }

    const officialReceiptRecord =
      records.find((r) => r.sourceSystem === 'official_receipt_ledger') ??
      records.find((r) => r.externalReceiptId !== null) ??
      null;
    const officialReceiptId = officialReceiptRecord?.externalReceiptId ?? null;

    // Prefer official receipt's amount when costKnown, otherwise any known record
    const knownAmountRecord =
      records.find(
        (r) =>
          r.sourceSystem === 'official_receipt_ledger' &&
          r.costKnown &&
          r.amountCents !== null,
      ) ??
      records.find((r) => r.costKnown && r.amountCents !== null) ??
      null;

    const k2Snapshot = k2ByDelegation.get(logicalDelegationId) ?? null;
    const maxRefundCents = records.reduce(
      (max, r) => Math.max(max, r.refundCents),
      0,
    );

    const reservedCents =
      k2Snapshot?.reservedCents ??
      knownAmountRecord?.amountCents ??
      0;

    let costClassification: DedupedLogicalUsageItem['costClassification'];
    let actualPaidCents: number | null;
    let unknownCostUpperBoundCents: number | null;
    let coverageGapCents = 0;

    if (knownAmountRecord && knownAmountRecord.amountCents !== null) {
      actualPaidCents = knownAmountRecord.amountCents;
      unknownCostUpperBoundCents = null;
      if (k2Snapshot?.status === 'manual_closed') {
        costClassification = 'reconciled_after_manual_close';
      } else if (maxRefundCents > 0) {
        costClassification = 'refunded_known';
      } else {
        costClassification = 'settled_known';
      }
      coverageGapCents = Math.max(0, actualPaidCents - reservedCents);
    } else {
      actualPaidCents = null;
      unknownCostUpperBoundCents =
        k2Snapshot?.unknownCostUpperBoundCents ??
        Math.max(reservedCents, 0);
      costClassification =
        k2Snapshot?.status === 'manual_closed'
          ? 'manual_closed_unknown_pending_reconciliation'
          : 'pending_remote_unknown';
      coverageGapCents = 0;
    }

    const executionMode =
      input.executionModeByDelegation[logicalDelegationId] ??
      (records.some((r) => r.sourceSystem === 'n1x_vllm_telemetry')
        ? 'n1x_vllm'
        : records.some((r) => r.sourceSystem === 'byos_local_receipt')
          ? 'byos_internal_self_use'
          : input.defaultExecutionMode);

    const displayName =
      officialReceiptRecord?.displayName ??
      records[0]?.displayName ??
      logicalDelegationId;

    const item = DedupedLogicalUsageItemSchema.parse({
      entryId: deterministicId(
        'rec',
        `${input.tenantId}:${input.periodLabel}:${logicalDelegationId}`,
      ),
      tenantId: input.tenantId,
      projectId: input.projectId,
      logicalDelegationId,
      displayName,
      executionMode,
      mergedMirrorKeys: uniqueMirrorKeys,
      officialReceiptId,
      countedQuantity: 1,
      reservedCents,
      actualPaidCents,
      refundCents: maxRefundCents,
      unknownCostUpperBoundCents,
      coverageGapCents,
      costClassification,
      reconciledByActorId: actualPaidCents !== null ? input.actorId : null,
      reconciledAt: actualPaidCents !== null ? generatedAt : null,
    });

    items.push(item);

    // Produce read-only diff against K2's quota ledger snapshot (NEVER mutate K2!)
    if (!k2Snapshot) {
      reconciliationDiffs.push({
        logicalDelegationId,
        displayName,
        diffType:
          actualPaidCents === null
            ? 'unknown_pending_reconciliation'
            : 'missing_in_k2_snapshot',
        reconciledActualPaidCents: actualPaidCents,
        k2SnapshotSettledCents: null,
        deltaCents: actualPaidCents,
        note:
          actualPaidCents === null
            ? '费用未知，保持与已知费用严格分离，待官方账单核对（未改动 K2 账本）'
            : '对账台账已归并唯一回执，K2 快照暂缺对应结算项，已生成只读差异建议',
      });
    } else if (actualPaidCents === null) {
      reconciliationDiffs.push({
        logicalDelegationId,
        displayName,
        diffType: 'unknown_pending_reconciliation',
        reconciledActualPaidCents: null,
        k2SnapshotSettledCents: k2Snapshot.settledCents,
        deltaCents: null,
        note: '上游费用仍未知，仅保留上界估算，不自动释放或修改 K2 预占',
      });
    } else if (k2Snapshot.settledCents !== actualPaidCents) {
      const delta = actualPaidCents - (k2Snapshot.settledCents ?? 0);
      reconciliationDiffs.push({
        logicalDelegationId,
        displayName,
        diffType: 'amount_mismatch',
        reconciledActualPaidCents: actualPaidCents,
        k2SnapshotSettledCents: k2Snapshot.settledCents,
        deltaCents: delta,
        note: `对账回执金额 (${actualPaidCents}分) 与 K2 快照 (${k2Snapshot.settledCents ?? '未结算'}) 存在差额，已输出只读对账差异单`,
      });
    } else {
      reconciliationDiffs.push({
        logicalDelegationId,
        displayName,
        diffType: 'matched',
        reconciledActualPaidCents: actualPaidCents,
        k2SnapshotSettledCents: k2Snapshot.settledCents,
        deltaCents: 0,
        note: '对账金额与 K2 快照一致（只读核对通过）',
      });
    }
  }

  let totalActualPaidCents = 0;
  let totalRefundCents = 0;
  let totalCoverageGapCents = 0;
  let unknownCostItemCount = 0;
  let unknownCostUpperBoundTotalCents = 0;

  for (const item of items) {
    if (item.actualPaidCents !== null) {
      totalActualPaidCents += item.actualPaidCents;
    } else {
      unknownCostItemCount += 1;
      unknownCostUpperBoundTotalCents += item.unknownCostUpperBoundCents ?? 0;
    }
    totalRefundCents += item.refundCents;
    totalCoverageGapCents += item.coverageGapCents;
  }

  const netKnownSpendCents = totalActualPaidCents - totalRefundCents;

  const summary = ReconciliationSummarySchema.parse({
    tenantId: input.tenantId,
    periodLabel: input.periodLabel,
    rawMirrorRecordCount: input.records.length,
    dedupedLogicalItemCount: items.length,
    totalActualPaidCents,
    totalRefundCents,
    netKnownSpendCents,
    totalCoverageGapCents,
    unknownCostItemCount,
    unknownCostUpperBoundTotalCents,
    unknownStrictlySeparatedFromKnown: true,
    sameNameDistinctIdPreserved: true,
    generatedAt,
  });

  // Audit grouping by displayName to prove same-name distinct-ID items stayed separate
  const byDisplayName = new Map<string, string[]>();
  for (const item of items) {
    const list = byDisplayName.get(item.displayName) ?? [];
    list.push(item.logicalDelegationId);
    byDisplayName.set(item.displayName, list);
  }

  const byDisplayNameAudit = [...byDisplayName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([displayName, ids]) => ({
      displayName,
      distinctLogicalDelegationIds: ids,
      keptSeparate: true,
    }));

  return {
    reconciliationRunId: deterministicId(
      'recon',
      `${input.tenantId}:${input.periodLabel}:${input.records.length}:${generatedAt}`,
    ),
    tenantId: input.tenantId,
    projectId: input.projectId,
    periodLabel: input.periodLabel,
    rawRecordCount: input.records.length,
    dedupedCount: items.length,
    sameNameDistinctIdPreserved: true,
    unknownStrictlySeparatedFromKnown: true,
    quotaLedgerMutated: false,
    items,
    summary,
    reconciliationDiffs,
    pendingReviewItems,
    byDisplayNameAudit,
  };
}
