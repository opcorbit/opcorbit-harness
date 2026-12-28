import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  BillingCycleReportSchema,
  ExtendedLifecycleOptRecordSchema,
  type BillingCycleReport,
  type ExtendedLifecycleOptRecord,
} from '@contracts/extended-w3';
import {
  ActorIdSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  TenantIdSchema,
} from '@contracts/identity';

export class BillingAuditDomainError extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'BillingAuditDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function deterministicId(prefix: string, seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}_${digest}`;
}

const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date');
const CurrencyCodeSchema = z
  .string()
  .min(3)
  .max(8)
  .transform((v) => v.toUpperCase());

function addUtcDays(isoDate: string, days: number): string {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const y = Number.parseInt(yStr ?? '1970', 10);
  const m = Number.parseInt(mStr ?? '1', 10) - 1;
  const d = Number.parseInt(dStr ?? '1', 10);
  const dt = new Date(Date.UTC(y, m, d + days));
  const yyyy = String(dt.getUTCFullYear()).padStart(4, '0');
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/* ==========================================================================
 * US-155 (P8): Weekly Subscription Reconciliation
 * - Deduplicates identical billing receipt across month boundaries (counted ONCE).
 * - Separates renewal date vs actual charge; expiry NEVER implies renewed/charged.
 * - Failed charges NEVER count toward actualPaidCents.
 * - Groups changes & todos by (payerEntity, currency, billingPeriod).
 * - Zero auto-renew, zero real account queries (syntheticOnly=true).
 * - Quiet close allowed ONLY when sources complete and zero changes/todos/failures.
 * ========================================================================== */

export const WeeklySubscriptionScheduleSchema = z.object({
  subscriptionId: z.string().min(3).max(128),
  providerName: z.string().min(1).max(120),
  planName: z.string().min(1).max(120),
  payerEntity: z.string().min(1).max(120),
  currency: CurrencyCodeSchema,
  billingPeriod: z.string().min(4).max(32),
  expectedAmountCents: z.number().int().nonnegative(),
  previousAmountCents: z.number().int().nonnegative().nullable().default(null),
  renewalDueAt: IsoTimestampSchema,
  autoRenewEnabled: z.literal(false).default(false),
});

export const WeeklyBillingReceiptSchema = z.object({
  receiptId: z.string().min(3).max(128),
  originalTransactionId: z.string().min(3).max(128),
  subscriptionId: z.string().min(3).max(128),
  payerEntity: z.string().min(1).max(120),
  currency: CurrencyCodeSchema,
  observedBillingPeriod: z.string().min(4).max(32),
  sourceId: z.string().min(2).max(128),
  status: z.enum(['charged', 'failed', 'pending', 'refunded']),
  amountCents: z.number().int().nonnegative().nullable(),
  costKnown: z.boolean().default(true),
  actualChargedAt: IsoTimestampSchema.nullable(),
  observedAt: IsoTimestampSchema,
});

export const WeeklySubscriptionReconcileInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  actorId: ActorIdSchema,
  weekLabel: z.string().min(4).max(64),
  windowStartDate: IsoDateSchema,
  windowEndDate: IsoDateSchema,
  syntheticOnly: z.literal(true),
  expectedSources: z.array(z.string().min(2).max(128)).min(1),
  observedSources: z.array(z.string().min(2).max(128)),
  subscriptions: z.array(WeeklySubscriptionScheduleSchema),
  receipts: z.array(WeeklyBillingReceiptSchema),
  generatedAt: IsoTimestampSchema.optional(),
});

export type WeeklySubscriptionSchedule = z.infer<
  typeof WeeklySubscriptionScheduleSchema
>;
export type WeeklyBillingReceipt = z.infer<typeof WeeklyBillingReceiptSchema>;
export type WeeklySubscriptionReconcileInput = z.input<
  typeof WeeklySubscriptionReconcileInputSchema
>;

export interface DedupedSubscriptionReceipt {
  originalTransactionId: string;
  canonicalReceiptId: string;
  subscriptionId: string;
  payerEntity: string;
  currency: string;
  status: 'charged' | 'failed' | 'pending' | 'refunded';
  amountCents: number | null;
  costKnown: boolean;
  actualChargedAt: string | null;
  observedBillingPeriods: string[];
  observedReceiptIds: string[];
  observedSourceIds: string[];
  duplicateOccurrenceCount: number;
  crossedMonthBoundary: boolean;
  countedOnce: true;
  countedInActualPaid: boolean;
}

export interface SubscriptionRenewalAuditItem {
  subscriptionId: string;
  providerName: string;
  planName: string;
  payerEntity: string;
  currency: string;
  billingPeriod: string;
  expectedAmountCents: number;
  renewalDueAt: string;
  actualChargedAt: string | null;
  actualChargedCents: number;
  chargeStatus:
    | 'charged_verified'
    | 'renewal_due_unpaid'
    | 'upcoming_not_charged'
    | 'failed_charge_only'
    | 'pending_charge';
  expiryDoesNotImplyRenewed: true;
  autoRenewEnabled: false;
}

export interface WeeklyAuditChangeOrTodo {
  itemId: string;
  payerEntity: string;
  currency: string;
  billingPeriod: string;
  kind:
    | 'amount_changed'
    | 'failed_charge'
    | 'renewal_due_verify_charge'
    | 'missing_source'
    | 'cross_month_duplicate_collapsed'
    | 'unknown_cost_receipt';
  severity: 'info' | 'warn' | 'action_required';
  message: string;
  relatedId: string;
}

export interface PayerCurrencyPeriodSummary {
  groupKey: string;
  payerEntity: string;
  currency: string;
  billingPeriod: string;
  actualPaidCents: number;
  failedChargeCents: number;
  pendingChargeCents: number;
  unknownCostCount: number;
  dedupedReceiptCount: number;
  changes: WeeklyAuditChangeOrTodo[];
  todos: WeeklyAuditChangeOrTodo[];
}

export interface WeeklySubscriptionReconcileResult {
  usId: 'US-155';
  reportId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  weekLabel: string;
  windowStartDate: string;
  windowEndDate: string;
  syntheticOnly: true;
  realAccountQueried: false;
  autoRenewEnabled: false;
  autoRenewTriggered: false;
  failedChargesExcludedFromPaid: true;
  expiryDoesNotImplyRenewed: true;
  rawReceiptCount: number;
  dedupedReceiptCount: number;
  crossMonthDuplicatesCollapsed: number;
  totalActualPaidCents: number;
  totalFailedChargeCents: number;
  totalPendingChargeCents: number;
  unknownCostItemCount: number;
  sourcesComplete: boolean;
  missingSources: string[];
  quietCloseEligible: boolean;
  closureStatus: 'quiet_closed' | 'action_required';
  dedupedReceipts: DedupedSubscriptionReceipt[];
  failedCharges: DedupedSubscriptionReceipt[];
  subscriptionItems: SubscriptionRenewalAuditItem[];
  payerCurrencyGroups: PayerCurrencyPeriodSummary[];
  changes: WeeklyAuditChangeOrTodo[];
  todos: WeeklyAuditChangeOrTodo[];
  contractReport: BillingCycleReport;
  generatedAt: string;
}

export function reconcileWeeklySubscriptions(
  rawInput: WeeklySubscriptionReconcileInput,
): WeeklySubscriptionReconcileResult {
  const input = WeeklySubscriptionReconcileInputSchema.parse(rawInput);
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const generatedMs = Date.parse(generatedAt);

  // Check source completeness
  const observedSourceSet = new Set(input.observedSources);
  const missingSources = Array.from(new Set(input.expectedSources))
    .filter((s) => !observedSourceSet.has(s))
    .sort((a, b) => a.localeCompare(b));
  const sourcesComplete = missingSources.length === 0;

  // Deterministic deduplication strictly by originalTransactionId (across month boundaries!)
  const groupedReceipts = new Map<string, WeeklyBillingReceipt[]>();
  const sortedRawReceipts = [...input.receipts].sort((a, b) => {
    const txCmp = a.originalTransactionId.localeCompare(b.originalTransactionId);
    if (txCmp !== 0) return txCmp;
    const obsCmp = a.observedAt.localeCompare(b.observedAt);
    if (obsCmp !== 0) return obsCmp;
    return a.receiptId.localeCompare(b.receiptId);
  });

  for (const r of sortedRawReceipts) {
    const list = groupedReceipts.get(r.originalTransactionId) ?? [];
    list.push(r);
    groupedReceipts.set(r.originalTransactionId, list);
  }

  const dedupedReceipts: DedupedSubscriptionReceipt[] = [];
  const failedCharges: DedupedSubscriptionReceipt[] = [];
  const changes: WeeklyAuditChangeOrTodo[] = [];
  const todos: WeeklyAuditChangeOrTodo[] = [];

  let crossMonthDuplicatesCollapsed = 0;

  for (const originalTransactionId of [...groupedReceipts.keys()].sort((a, b) =>
    a.localeCompare(b),
  )) {
    const occurrences = groupedReceipts.get(originalTransactionId)!;
    // Pick highest-precedence settled/charged observation deterministically
    const canonical =
      occurrences.find((o) => o.status === 'charged' && o.costKnown && o.amountCents !== null) ??
      occurrences.find((o) => o.status === 'charged') ??
      occurrences.find((o) => o.status === 'refunded') ??
      occurrences.find((o) => o.status === 'pending') ??
      occurrences[0]!;

    const observedBillingPeriods = Array.from(
      new Set(occurrences.map((o) => o.observedBillingPeriod)),
    ).sort((a, b) => a.localeCompare(b));
    const observedReceiptIds = Array.from(
      new Set(occurrences.map((o) => o.receiptId)),
    ).sort((a, b) => a.localeCompare(b));
    const observedSourceIds = Array.from(
      new Set(occurrences.map((o) => o.sourceId)),
    ).sort((a, b) => a.localeCompare(b));

    const duplicateOccurrenceCount = Math.max(0, occurrences.length - 1);
    const crossedMonthBoundary = observedBillingPeriods.length > 1;
    if (crossedMonthBoundary && duplicateOccurrenceCount > 0) {
      crossMonthDuplicatesCollapsed += duplicateOccurrenceCount;
    }

    // Failed charges NEVER count toward actualPaidCents
    const countedInActualPaid =
      canonical.status === 'charged' &&
      canonical.costKnown &&
      canonical.amountCents !== null;

    const deduped: DedupedSubscriptionReceipt = {
      originalTransactionId,
      canonicalReceiptId: canonical.receiptId,
      subscriptionId: canonical.subscriptionId,
      payerEntity: canonical.payerEntity,
      currency: canonical.currency,
      status: canonical.status,
      amountCents: canonical.costKnown ? canonical.amountCents : null,
      costKnown: canonical.costKnown && canonical.amountCents !== null,
      actualChargedAt: canonical.status === 'charged' ? canonical.actualChargedAt : null,
      observedBillingPeriods,
      observedReceiptIds,
      observedSourceIds,
      duplicateOccurrenceCount,
      crossedMonthBoundary,
      countedOnce: true,
      countedInActualPaid,
    };

    dedupedReceipts.push(deduped);

    if (deduped.status === 'failed') {
      failedCharges.push(deduped);
      todos.push({
        itemId: deterministicId('todo_fail', originalTransactionId),
        payerEntity: deduped.payerEntity,
        currency: deduped.currency,
        billingPeriod: observedBillingPeriods[0] ?? input.weekLabel,
        kind: 'failed_charge',
        severity: 'action_required',
        message: `扣款失败未计入实付 (${originalTransactionId})，请核实付款方式并决定是否手动续期`,
        relatedId: originalTransactionId,
      });
    } else if (!deduped.costKnown) {
      todos.push({
        itemId: deterministicId('todo_unk', originalTransactionId),
        payerEntity: deduped.payerEntity,
        currency: deduped.currency,
        billingPeriod: observedBillingPeriods[0] ?? input.weekLabel,
        kind: 'unknown_cost_receipt',
        severity: 'warn',
        message: `收据 ${originalTransactionId} 金额未知，暂不计入已知实付`,
        relatedId: originalTransactionId,
      });
    }

    if (crossedMonthBoundary && duplicateOccurrenceCount > 0) {
      changes.push({
        itemId: deterministicId('chg_dup', originalTransactionId),
        payerEntity: deduped.payerEntity,
        currency: deduped.currency,
        billingPeriod: observedBillingPeriods[0] ?? input.weekLabel,
        kind: 'cross_month_duplicate_collapsed',
        severity: 'info',
        message: `凭证 ${originalTransactionId} 跨月出现于 [${observedBillingPeriods.join(', ')}]，已按原交易身份去重并仅计一次`,
        relatedId: originalTransactionId,
      });
    }
  }

  // Evaluate subscription schedule vs actual charges (renewal date strictly separated from actual charge!)
  const subscriptionItems: SubscriptionRenewalAuditItem[] = [];
  for (const sub of input.subscriptions) {
    const matching = dedupedReceipts.filter(
      (r) => r.subscriptionId === sub.subscriptionId,
    );
    const charged = matching.filter((r) => r.countedInActualPaid);
    const failed = matching.filter((r) => r.status === 'failed');
    const pending = matching.filter((r) => r.status === 'pending');

    const actualChargedCents = charged.reduce(
      (sum, r) => sum + (r.amountCents ?? 0),
      0,
    );
    const actualChargedAt = charged[0]?.actualChargedAt ?? null;
    const dueMs = Date.parse(sub.renewalDueAt);
    const renewalDueReached = Number.isFinite(dueMs) && dueMs <= generatedMs;

    let chargeStatus: SubscriptionRenewalAuditItem['chargeStatus'];
    if (charged.length > 0) {
      chargeStatus = 'charged_verified';
    } else if (failed.length > 0) {
      chargeStatus = 'failed_charge_only';
    } else if (pending.length > 0) {
      chargeStatus = 'pending_charge';
    } else if (renewalDueReached) {
      // Expiry/renewal date reached WITHOUT actual charge NEVER implies renewed!
      chargeStatus = 'renewal_due_unpaid';
      todos.push({
        itemId: deterministicId('todo_ren', `${sub.subscriptionId}:${sub.billingPeriod}`),
        payerEntity: sub.payerEntity,
        currency: sub.currency,
        billingPeriod: sub.billingPeriod,
        kind: 'renewal_due_verify_charge',
        severity: 'action_required',
        message: `${sub.providerName} ${sub.planName} 已到续费日 (${sub.renewalDueAt}) 但无实扣回执，不视作已续费且不会自动续费`,
        relatedId: sub.subscriptionId,
      });
    } else {
      chargeStatus = 'upcoming_not_charged';
    }

    if (
      sub.previousAmountCents !== null &&
      sub.previousAmountCents !== sub.expectedAmountCents
    ) {
      changes.push({
        itemId: deterministicId('chg_amt', `${sub.subscriptionId}:${sub.billingPeriod}`),
        payerEntity: sub.payerEntity,
        currency: sub.currency,
        billingPeriod: sub.billingPeriod,
        kind: 'amount_changed',
        severity: 'warn',
        message: `${sub.providerName} ${sub.planName} 周期费用变动：${sub.previousAmountCents} -> ${sub.expectedAmountCents} (${sub.currency})`,
        relatedId: sub.subscriptionId,
      });
    }

    subscriptionItems.push({
      subscriptionId: sub.subscriptionId,
      providerName: sub.providerName,
      planName: sub.planName,
      payerEntity: sub.payerEntity,
      currency: sub.currency,
      billingPeriod: sub.billingPeriod,
      expectedAmountCents: sub.expectedAmountCents,
      renewalDueAt: sub.renewalDueAt,
      actualChargedAt,
      actualChargedCents,
      chargeStatus,
      expiryDoesNotImplyRenewed: true,
      autoRenewEnabled: false,
    });
  }

  for (const src of missingSources) {
    todos.push({
      itemId: deterministicId('todo_src', `${input.weekLabel}:${src}`),
      payerEntity: 'ALL',
      currency: 'MULTI',
      billingPeriod: input.weekLabel,
      kind: 'missing_source',
      severity: 'action_required',
      message: `缺少对账来源 ${src}，不允许安静收尾`,
      relatedId: src,
    });
  }

  // Group strictly by (payerEntity, currency, billingPeriod)
  const groupMap = new Map<string, PayerCurrencyPeriodSummary>();
  const ensureGroup = (payerEntity: string, currency: string, billingPeriod: string) => {
    const groupKey = `${payerEntity}::${currency}::${billingPeriod}`;
    let g = groupMap.get(groupKey);
    if (!g) {
      g = {
        groupKey,
        payerEntity,
        currency,
        billingPeriod,
        actualPaidCents: 0,
        failedChargeCents: 0,
        pendingChargeCents: 0,
        unknownCostCount: 0,
        dedupedReceiptCount: 0,
        changes: [],
        todos: [],
      };
      groupMap.set(groupKey, g);
    }
    return g;
  };

  for (const sub of subscriptionItems) {
    ensureGroup(sub.payerEntity, sub.currency, sub.billingPeriod);
  }

  for (const r of dedupedReceipts) {
    const primaryPeriod = r.observedBillingPeriods[0] ?? input.weekLabel;
    const g = ensureGroup(r.payerEntity, r.currency, primaryPeriod);
    g.dedupedReceiptCount += 1;
    if (r.countedInActualPaid && r.amountCents !== null) {
      g.actualPaidCents += r.amountCents;
    } else if (r.status === 'failed') {
      g.failedChargeCents += r.amountCents ?? 0;
    } else if (r.status === 'pending') {
      g.pendingChargeCents += r.amountCents ?? 0;
    }
    if (!r.costKnown) {
      g.unknownCostCount += 1;
    }
  }

  for (const c of changes) {
    const g = ensureGroup(c.payerEntity, c.currency, c.billingPeriod);
    g.changes.push(c);
  }
  for (const t of todos) {
    if (t.payerEntity !== 'ALL') {
      const g = ensureGroup(t.payerEntity, t.currency, t.billingPeriod);
      g.todos.push(t);
    }
  }

  const payerCurrencyGroups = [...groupMap.values()].sort((a, b) =>
    a.groupKey.localeCompare(b.groupKey),
  );

  const totalActualPaidCents = dedupedReceipts.reduce(
    (sum, r) => sum + (r.countedInActualPaid && r.amountCents !== null ? r.amountCents : 0),
    0,
  );
  const totalFailedChargeCents = failedCharges.reduce(
    (sum, r) => sum + (r.amountCents ?? 0),
    0,
  );
  const totalPendingChargeCents = dedupedReceipts.reduce(
    (sum, r) => sum + (r.status === 'pending' ? (r.amountCents ?? 0) : 0),
    0,
  );
  const unknownCostItemCount = dedupedReceipts.filter((r) => !r.costKnown).length;

  const quietCloseEligible =
    sourcesComplete &&
    changes.length === 0 &&
    todos.length === 0 &&
    failedCharges.length === 0;

  const reportId = deterministicId(
    'bcr_wk',
    `${input.tenantId}:${input.projectId}:${input.weekLabel}`,
  );

  const contractReport = BillingCycleReportSchema.parse({
    reportId,
    tenantId: input.tenantId,
    periodKind: 'weekly',
    earlyWindowDays: 3,
    lateWindowDays: 4,
    knownActualPaidCents: totalActualPaidCents,
    unknownCostItemCount,
    unknownCostRankHidden: true,
    coverageGapCents: totalPendingChargeCents,
    autoRenewEnabled: false,
    generatedAt,
  });

  return {
    usId: 'US-155',
    reportId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    weekLabel: input.weekLabel,
    windowStartDate: input.windowStartDate,
    windowEndDate: input.windowEndDate,
    syntheticOnly: true,
    realAccountQueried: false,
    autoRenewEnabled: false,
    autoRenewTriggered: false,
    failedChargesExcludedFromPaid: true,
    expiryDoesNotImplyRenewed: true,
    rawReceiptCount: input.receipts.length,
    dedupedReceiptCount: dedupedReceipts.length,
    crossMonthDuplicatesCollapsed,
    totalActualPaidCents,
    totalFailedChargeCents,
    totalPendingChargeCents,
    unknownCostItemCount,
    sourcesComplete,
    missingSources,
    quietCloseEligible,
    closureStatus: quietCloseEligible ? 'quiet_closed' : 'action_required',
    dedupedReceipts,
    failedCharges,
    subscriptionItems,
    payerCurrencyGroups,
    changes,
    todos,
    contractReport,
    generatedAt,
  };
}

/* ==========================================================================
 * US-156 (L2): Cross-Period Split Accounting
 * - Separates subscription vs PAYG vs model breakdown.
 * - Handles cross-period duplicates, partial refunds, and out-of-order receipts
 *   deterministically without double-reversing.
 * - Keeps reconciled (已核) vs pending/reserved/unmatched (未决) strictly separate.
 * ========================================================================== */

export const SplitChargeReceiptSchema = z.object({
  receiptKey: z.string().min(3).max(160),
  originalTransactionId: z.string().min(3).max(128),
  category: z.enum(['subscription', 'payg', 'model_usage']),
  payerEntity: z.string().min(1).max(120),
  currency: CurrencyCodeSchema,
  originalBillingPeriod: z.string().min(4).max(32),
  observedInPeriod: z.string().min(4).max(32),
  postingStatus: z.enum([
    'settled',
    'pending',
    'reserved',
    'unmatched_request',
    'pending_remote_unknown',
  ]),
  amountCents: z.number().int().nonnegative().nullable(),
  modelName: z.string().min(1).max(128).nullable().default(null),
  linkedPaygTransactionId: z.string().min(3).max(128).nullable().default(null),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  pendingReason: z.string().min(1).max(240).nullable().default(null),
  observedAt: IsoTimestampSchema,
});

export const SplitRefundReceiptSchema = z.object({
  refundId: z.string().min(3).max(128),
  originalTransactionId: z.string().min(3).max(128),
  payerEntity: z.string().min(1).max(120),
  currency: CurrencyCodeSchema,
  originalBillingPeriod: z.string().min(4).max(32),
  observedInPeriod: z.string().min(4).max(32),
  refundAmountCents: z.number().int().positive(),
  postingStatus: z.enum(['settled', 'pending']).default('settled'),
  observedAt: IsoTimestampSchema,
});

export const CrossPeriodSplitAccountingInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  actorId: ActorIdSchema,
  reconciliationPeriod: z.string().min(4).max(32),
  syntheticOnly: z.literal(true),
  charges: z.array(SplitChargeReceiptSchema),
  refunds: z.array(SplitRefundReceiptSchema).default([]),
  generatedAt: IsoTimestampSchema.optional(),
});

export type SplitChargeReceipt = z.infer<typeof SplitChargeReceiptSchema>;
export type SplitRefundReceipt = z.infer<typeof SplitRefundReceiptSchema>;
export type CrossPeriodSplitAccountingInput = z.input<
  typeof CrossPeriodSplitAccountingInputSchema
>;

export interface ReconciledSplitEntry {
  originalTransactionId: string;
  category: 'subscription' | 'payg' | 'model_usage';
  payerEntity: string;
  currency: string;
  originalBillingPeriod: string;
  observedInPeriods: string[];
  duplicateReceiptKeys: string[];
  duplicateEvidence: string | null;
  settledPaidCents: number;
  settledRefundCents: number;
  knownNetCents: number;
  linkedRefundIds: string[];
  modelName: string | null;
  attributedToPaygTransactionId: string | null;
  countedInHeadlinePaid: boolean;
}

export interface PendingSplitEntry {
  entryKey: string;
  originalTransactionId: string;
  category: 'subscription' | 'payg' | 'model_usage' | 'refund';
  payerEntity: string;
  currency: string;
  originalBillingPeriod: string;
  observedInPeriods: string[];
  status:
    | 'reserved'
    | 'unmatched_request'
    | 'pending'
    | 'pending_remote_unknown'
    | 'refund_awaiting_original_charge'
    | 'refund_pending_settlement'
    | 'refund_exceeds_original_charge';
  amountCents: number | null;
  pendingReason: string;
  relatedRefundId: string | null;
}

export interface SplitCategoryBreakdown {
  category: 'subscription' | 'payg' | 'model_usage';
  reconciledCount: number;
  actualPaidCents: number;
  refundCents: number;
  knownNetSpendCents: number;
  reservedCents: number;
  pendingCount: number;
}

export interface ModelUsageSplitBreakdown {
  modelName: string;
  currency: string;
  payerEntity: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  knownCostCents: number;
  unknownCostCount: number;
  attributedToPaygCount: number;
  standaloneSettledCount: number;
}

export interface SplitPayerCurrencyLedger {
  ledgerKey: string;
  payerEntity: string;
  currency: string;
  actualPaidCents: number;
  settledRefundCents: number;
  knownNetSpendCents: number;
  reservedCents: number;
  unmatchedRequestCount: number;
  unmatchedEstimatedCents: number;
  pendingEntryCount: number;
}

export interface CrossPeriodSplitAccountingResult {
  usId: 'US-156';
  runId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  reconciliationPeriod: string;
  syntheticOnly: true;
  periodSeparatedFromIdentity: true;
  outOfOrderDeterministic: true;
  doubleReversalPrevented: true;
  reconciledSeparatedFromPending: true;
  rawChargeReceiptCount: number;
  rawRefundReceiptCount: number;
  dedupedChargeCount: number;
  dedupedRefundCount: number;
  duplicateChargesCollapsed: number;
  duplicateRefundsCollapsed: number;
  totalActualPaidCents: number;
  totalSettledRefundCents: number;
  knownNetSpendCents: number;
  totalReservedCents: number;
  unmatchedRequestCount: number;
  subscriptionBucket: SplitCategoryBreakdown;
  paygBucket: SplitCategoryBreakdown;
  modelUsageBucket: SplitCategoryBreakdown;
  modelBreakdown: ModelUsageSplitBreakdown[];
  ledgersByPayerCurrency: SplitPayerCurrencyLedger[];
  reconciledEntries: ReconciledSplitEntry[];
  pendingEntries: PendingSplitEntry[];
  l2Record: ExtendedLifecycleOptRecord;
  generatedAt: string;
}

export function reconcileCrossPeriodSplitAccounting(
  rawInput: CrossPeriodSplitAccountingInput,
): CrossPeriodSplitAccountingResult {
  const input = CrossPeriodSplitAccountingInputSchema.parse(rawInput);
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  // 1. Canonical sort of ALL inputs so out-of-order arrival converges deterministically
  const sortedCharges = [...input.charges].sort((a, b) => {
    const tx = a.originalTransactionId.localeCompare(b.originalTransactionId);
    if (tx !== 0) return tx;
    const stRank = (s: SplitChargeReceipt['postingStatus']) =>
      s === 'settled' ? 0 : s === 'reserved' ? 1 : s === 'pending' ? 2 : 3;
    const st = stRank(a.postingStatus) - stRank(b.postingStatus);
    if (st !== 0) return st;
    const obs = a.observedAt.localeCompare(b.observedAt);
    if (obs !== 0) return obs;
    return a.receiptKey.localeCompare(b.receiptKey);
  });

  const sortedRefunds = [...input.refunds].sort((a, b) => {
    const idCmp = a.refundId.localeCompare(b.refundId);
    if (idCmp !== 0) return idCmp;
    const stRank = (s: SplitRefundReceipt['postingStatus']) => (s === 'settled' ? 0 : 1);
    const st = stRank(a.postingStatus) - stRank(b.postingStatus);
    if (st !== 0) return st;
    return a.observedAt.localeCompare(b.observedAt);
  });

  // 2. Deduplicate charges strictly by originalTransactionId (identity separated from billingPeriod)
  const chargesByTx = new Map<string, SplitChargeReceipt[]>();
  for (const ch of sortedCharges) {
    const arr = chargesByTx.get(ch.originalTransactionId) ?? [];
    arr.push(ch);
    chargesByTx.set(ch.originalTransactionId, arr);
  }

  // 3. Deduplicate refunds strictly by independent refundId (prevents duplicate refund double-reversal!)
  const refundsById = new Map<string, SplitRefundReceipt[]>();
  for (const rf of sortedRefunds) {
    const arr = refundsById.get(rf.refundId) ?? [];
    arr.push(rf);
    refundsById.set(rf.refundId, arr);
  }

  let duplicateChargesCollapsed = 0;
  let duplicateRefundsCollapsed = 0;

  interface CanonicalRefund {
    refundId: string;
    originalTransactionId: string;
    payerEntity: string;
    currency: string;
    originalBillingPeriod: string;
    observedInPeriods: string[];
    refundAmountCents: number;
    postingStatus: 'settled' | 'pending';
  }

  const canonicalRefunds: CanonicalRefund[] = [];
  for (const refundId of [...refundsById.keys()].sort((a, b) => a.localeCompare(b))) {
    const occurrences = refundsById.get(refundId)!;
    duplicateRefundsCollapsed += Math.max(0, occurrences.length - 1);
    const chosen = occurrences.find((o) => o.postingStatus === 'settled') ?? occurrences[0]!;
    const observedInPeriods = Array.from(
      new Set(occurrences.map((o) => o.observedInPeriod)),
    ).sort((a, b) => a.localeCompare(b));
    canonicalRefunds.push({
      refundId,
      originalTransactionId: chosen.originalTransactionId,
      payerEntity: chosen.payerEntity,
      currency: chosen.currency,
      originalBillingPeriod: chosen.originalBillingPeriod,
      observedInPeriods,
      refundAmountCents: chosen.refundAmountCents,
      postingStatus: chosen.postingStatus,
    });
  }

  const settledRefundsByOriginalTx = new Map<string, CanonicalRefund[]>();
  const pendingEntries: PendingSplitEntry[] = [];

  for (const rf of canonicalRefunds) {
    if (rf.postingStatus !== 'settled') {
      pendingEntries.push({
        entryKey: `refund_pending:${rf.refundId}`,
        originalTransactionId: rf.originalTransactionId,
        category: 'refund',
        payerEntity: rf.payerEntity,
        currency: rf.currency,
        originalBillingPeriod: rf.originalBillingPeriod,
        observedInPeriods: rf.observedInPeriods,
        status: 'refund_pending_settlement',
        amountCents: rf.refundAmountCents,
        pendingReason: `退款 ${rf.refundId} 尚未正式入账，暂不冲减已知净支出`,
        relatedRefundId: rf.refundId,
      });
      continue;
    }
    const list = settledRefundsByOriginalTx.get(rf.originalTransactionId) ?? [];
    list.push(rf);
    settledRefundsByOriginalTx.set(rf.originalTransactionId, list);
  }

  const reconciledEntries: ReconciledSplitEntry[] = [];
  const consumedRefundTxIds = new Set<string>();
  const modelMap = new Map<string, ModelUsageSplitBreakdown>();

  for (const originalTransactionId of [...chargesByTx.keys()].sort((a, b) =>
    a.localeCompare(b),
  )) {
    const occurrences = chargesByTx.get(originalTransactionId)!;
    duplicateChargesCollapsed += Math.max(0, occurrences.length - 1);

    const settledObs = occurrences.find(
      (o) => o.postingStatus === 'settled' && o.amountCents !== null,
    );
    const chosen = settledObs ?? occurrences[0]!;
    const observedInPeriods = Array.from(
      new Set(occurrences.map((o) => o.observedInPeriod)),
    ).sort((a, b) => a.localeCompare(b));
    const receiptKeys = Array.from(
      new Set(occurrences.map((o) => o.receiptKey)),
    ).sort((a, b) => a.localeCompare(b));

    const duplicateEvidence =
      occurrences.length > 1
        ? `原交易 ${originalTransactionId} 在账期 [${observedInPeriods.join(', ')}] 出现 ${occurrences.length} 条回执 (${receiptKeys.join(', ')})，已合并去重`
        : null;

    // Track model-level breakdown when category === 'model_usage' or modelName provided
    if (chosen.category === 'model_usage' || chosen.modelName !== null) {
      const mName = chosen.modelName ?? 'unknown_model';
      const mKey = `${chosen.payerEntity}::${chosen.currency}::${mName}`;
      let mb = modelMap.get(mKey);
      if (!mb) {
        mb = {
          modelName: mName,
          currency: chosen.currency,
          payerEntity: chosen.payerEntity,
          requestCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          knownCostCents: 0,
          unknownCostCount: 0,
          attributedToPaygCount: 0,
          standaloneSettledCount: 0,
        };
        modelMap.set(mKey, mb);
      }
      mb.requestCount += 1;
      mb.inputTokens += chosen.inputTokens;
      mb.outputTokens += chosen.outputTokens;
      if (chosen.postingStatus === 'settled' && chosen.amountCents !== null) {
        mb.knownCostCents += chosen.amountCents;
        if (chosen.category === 'model_usage' && chosen.linkedPaygTransactionId) {
          mb.attributedToPaygCount += 1;
        } else {
          mb.standaloneSettledCount += 1;
        }
      } else {
        mb.unknownCostCount += 1;
      }
    }

    if (settledObs && settledObs.amountCents !== null) {
      const attributedToPayg =
        settledObs.category === 'model_usage' &&
        settledObs.linkedPaygTransactionId !== null;
      const countedInHeadlinePaid = !attributedToPayg;

      const matchedRefunds = settledRefundsByOriginalTx.get(originalTransactionId) ?? [];
      consumedRefundTxIds.add(originalTransactionId);

      // Apply partial/full refunds strictly matching payer & currency, capped at original charge
      let appliedRefundCents = 0;
      const linkedRefundIds: string[] = [];
      for (const rf of matchedRefunds) {
        if (
          rf.payerEntity !== settledObs.payerEntity ||
          rf.currency !== settledObs.currency
        ) {
          pendingEntries.push({
            entryKey: `refund_mismatch:${rf.refundId}`,
            originalTransactionId,
            category: 'refund',
            payerEntity: rf.payerEntity,
            currency: rf.currency,
            originalBillingPeriod: rf.originalBillingPeriod,
            observedInPeriods: rf.observedInPeriods,
            status: 'refund_awaiting_original_charge',
            amountCents: rf.refundAmountCents,
            pendingReason: `退款 ${rf.refundId} 付款主体或币种与原交易不一致，需人工核销`,
            relatedRefundId: rf.refundId,
          });
          continue;
        }

        const remainingRefundable = settledObs.amountCents - appliedRefundCents;
        if (rf.refundAmountCents > remainingRefundable) {
          const overflow = rf.refundAmountCents - remainingRefundable;
          if (remainingRefundable > 0) {
            appliedRefundCents += remainingRefundable;
            linkedRefundIds.push(rf.refundId);
          }
          pendingEntries.push({
            entryKey: `refund_overflow:${rf.refundId}`,
            originalTransactionId,
            category: 'refund',
            payerEntity: rf.payerEntity,
            currency: rf.currency,
            originalBillingPeriod: rf.originalBillingPeriod,
            observedInPeriods: rf.observedInPeriods,
            status: 'refund_exceeds_original_charge',
            amountCents: overflow,
            pendingReason: `退款 ${rf.refundId} 超出原交易已付金额 ${overflow} 分，已阻断重复冲账并转待核`,
            relatedRefundId: rf.refundId,
          });
        } else {
          appliedRefundCents += rf.refundAmountCents;
          linkedRefundIds.push(rf.refundId);
        }
      }

      reconciledEntries.push({
        originalTransactionId,
        category: settledObs.category,
        payerEntity: settledObs.payerEntity,
        currency: settledObs.currency,
        originalBillingPeriod: settledObs.originalBillingPeriod,
        observedInPeriods,
        duplicateReceiptKeys: receiptKeys,
        duplicateEvidence,
        settledPaidCents: settledObs.amountCents,
        settledRefundCents: appliedRefundCents,
        knownNetCents: settledObs.amountCents - appliedRefundCents,
        linkedRefundIds,
        modelName: settledObs.modelName,
        attributedToPaygTransactionId: settledObs.linkedPaygTransactionId,
        countedInHeadlinePaid,
      });
    } else {
      const defaultReason =
        chosen.postingStatus === 'reserved'
          ? '预占额度尚未完成正式入账结算，单列不计入已知实付'
          : chosen.postingStatus === 'unmatched_request'
            ? '请求尚未匹配到正式账单回执，单列待核'
            : chosen.postingStatus === 'pending_remote_unknown'
              ? '远端计费状态未知，单列待核'
              : '交易尚未入账，单列待核';

      pendingEntries.push({
        entryKey: `charge_pending:${originalTransactionId}`,
        originalTransactionId,
        category: chosen.category,
        payerEntity: chosen.payerEntity,
        currency: chosen.currency,
        originalBillingPeriod: chosen.originalBillingPeriod,
        observedInPeriods,
        status:
          chosen.postingStatus === 'settled'
            ? 'pending_remote_unknown'
            : chosen.postingStatus,
        amountCents: chosen.amountCents,
        pendingReason: chosen.pendingReason ?? defaultReason,
        relatedRefundId: null,
      });
    }
  }

  // 4. Orphan settled refunds whose original charge has not settled/arrived yet -> pending (NEVER corrupt net spend!)
  for (const [origTxId, orphanRefunds] of settledRefundsByOriginalTx.entries()) {
    if (consumedRefundTxIds.has(origTxId)) continue;
    for (const rf of orphanRefunds) {
      pendingEntries.push({
        entryKey: `refund_orphan:${rf.refundId}`,
        originalTransactionId: origTxId,
        category: 'refund',
        payerEntity: rf.payerEntity,
        currency: rf.currency,
        originalBillingPeriod: rf.originalBillingPeriod,
        observedInPeriods: rf.observedInPeriods,
        status: 'refund_awaiting_original_charge',
        amountCents: rf.refundAmountCents,
        pendingReason: `乱序退款回执 ${rf.refundId} 尚未关联到已入账原交易 ${origTxId}，暂单列待核避免误冲账`,
        relatedRefundId: rf.refundId,
      });
    }
  }

  pendingEntries.sort((a, b) => a.entryKey.localeCompare(b.entryKey));

  // 5. Build category buckets (subscription vs PAYG vs model_usage) & payer/currency ledgers
  const buildCategoryBucket = (
    cat: 'subscription' | 'payg' | 'model_usage',
  ): SplitCategoryBreakdown => {
    const rec = reconciledEntries.filter((e) => e.category === cat);
    const pend = pendingEntries.filter((p) => p.category === cat);
    const actualPaidCents = rec.reduce((sum, e) => sum + e.settledPaidCents, 0);
    const refundCents = rec.reduce((sum, e) => sum + e.settledRefundCents, 0);
    const reservedCents = pend
      .filter((p) => p.status === 'reserved')
      .reduce((sum, p) => sum + (p.amountCents ?? 0), 0);
    return {
      category: cat,
      reconciledCount: rec.length,
      actualPaidCents,
      refundCents,
      knownNetSpendCents: actualPaidCents - refundCents,
      reservedCents,
      pendingCount: pend.length,
    };
  };

  const subscriptionBucket = buildCategoryBucket('subscription');
  const paygBucket = buildCategoryBucket('payg');
  const modelUsageBucket = buildCategoryBucket('model_usage');

  const ledgerMap = new Map<string, SplitPayerCurrencyLedger>();
  const ensureLedger = (payerEntity: string, currency: string) => {
    const ledgerKey = `${payerEntity}::${currency}`;
    let l = ledgerMap.get(ledgerKey);
    if (!l) {
      l = {
        ledgerKey,
        payerEntity,
        currency,
        actualPaidCents: 0,
        settledRefundCents: 0,
        knownNetSpendCents: 0,
        reservedCents: 0,
        unmatchedRequestCount: 0,
        unmatchedEstimatedCents: 0,
        pendingEntryCount: 0,
      };
      ledgerMap.set(ledgerKey, l);
    }
    return l;
  };

  for (const e of reconciledEntries) {
    const l = ensureLedger(e.payerEntity, e.currency);
    if (e.countedInHeadlinePaid) {
      l.actualPaidCents += e.settledPaidCents;
      l.settledRefundCents += e.settledRefundCents;
      l.knownNetSpendCents = l.actualPaidCents - l.settledRefundCents;
    }
  }

  for (const p of pendingEntries) {
    const l = ensureLedger(p.payerEntity, p.currency);
    l.pendingEntryCount += 1;
    if (p.status === 'reserved') {
      l.reservedCents += p.amountCents ?? 0;
    } else if (p.status === 'unmatched_request') {
      l.unmatchedRequestCount += 1;
      l.unmatchedEstimatedCents += p.amountCents ?? 0;
    }
  }

  const ledgersByPayerCurrency = [...ledgerMap.values()].sort((a, b) =>
    a.ledgerKey.localeCompare(b.ledgerKey),
  );

  const totalActualPaidCents = ledgersByPayerCurrency.reduce(
    (sum, l) => sum + l.actualPaidCents,
    0,
  );
  const totalSettledRefundCents = ledgersByPayerCurrency.reduce(
    (sum, l) => sum + l.settledRefundCents,
    0,
  );
  const knownNetSpendCents = totalActualPaidCents - totalSettledRefundCents;
  const totalReservedCents = ledgersByPayerCurrency.reduce(
    (sum, l) => sum + l.reservedCents,
    0,
  );
  const unmatchedRequestCount = ledgersByPayerCurrency.reduce(
    (sum, l) => sum + l.unmatchedRequestCount,
    0,
  );

  const modelBreakdown = [...modelMap.values()].sort((a, b) =>
    `${a.payerEntity}:${a.currency}:${a.modelName}`.localeCompare(
      `${b.payerEntity}:${b.currency}:${b.modelName}`,
    ),
  );

  const runId = deterministicId(
    'split',
    `${input.tenantId}:${input.projectId}:${input.reconciliationPeriod}:${totalActualPaidCents}:${totalSettledRefundCents}:${pendingEntries.length}`,
  );

  const l2Record = ExtendedLifecycleOptRecordSchema.parse({
    recordId: deterministicId('l2_156', runId),
    tenantId: input.tenantId,
    usId: 'US-156',
    category: 'l2_lifecycle',
    explicitOptIn: true,
    nonDestructive: true,
    auditSummary: `Period ${input.reconciliationPeriod}: paid=${totalActualPaidCents}, refund=${totalSettledRefundCents}, net=${knownNetSpendCents}, reserved=${totalReservedCents}, unmatched=${unmatchedRequestCount}`,
    recordedAt: generatedAt,
  });

  return {
    usId: 'US-156',
    runId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    reconciliationPeriod: input.reconciliationPeriod,
    syntheticOnly: true,
    periodSeparatedFromIdentity: true,
    outOfOrderDeterministic: true,
    doubleReversalPrevented: true,
    reconciledSeparatedFromPending: true,
    rawChargeReceiptCount: input.charges.length,
    rawRefundReceiptCount: input.refunds.length,
    dedupedChargeCount: chargesByTx.size,
    dedupedRefundCount: canonicalRefunds.length,
    duplicateChargesCollapsed,
    duplicateRefundsCollapsed,
    totalActualPaidCents,
    totalSettledRefundCents,
    knownNetSpendCents,
    totalReservedCents,
    unmatchedRequestCount,
    subscriptionBucket,
    paygBucket,
    modelUsageBucket,
    modelBreakdown,
    ledgersByPayerCurrency,
    reconciledEntries,
    pendingEntries,
    l2Record,
    generatedAt,
  };
}

/* ==========================================================================
 * US-163 (P8): Monthly Usage & Coverage Gap (8-day / 22-day split)
 * - Hides unknown-cost rankings (NEVER ranks unknown as cheap or zero!).
 * - Splits 30-day cycle cleanly into 8-day earlyWindow + 22-day lateWindow.
 * - Background health events NEVER pad user coverage!
 * - Missing coverage days strictly separated from covered-no-activity days.
 * - Current day explicitly marked in-progress with asOfTimestamp.
 * - Same-source mirror records deduplicated & traceable.
 * ========================================================================== */

export const MonthlyTelemetryRecordSchema = z.object({
  logicalEventId: z.string().min(3).max(128),
  mirrorKey: z.string().min(3).max(160),
  sourceId: z.string().min(2).max(128),
  date: IsoDateSchema,
  eventKind: z.enum([
    'user_activity',
    'user_coverage_confirmed_idle',
    'background_health_check',
    'heartbeat',
    'daemon_probe',
  ]),
  userInputSignals: z.number().int().nonnegative().default(0),
  workItemCount: z.number().int().nonnegative().default(0),
  subtaskCount: z.number().int().nonnegative().default(0),
  dispatchCount: z.number().int().nonnegative().default(0),
  modelName: z.string().min(1).max(128).nullable().default(null),
  tokenCount: z.number().int().nonnegative().default(0),
  costKnown: z.boolean().default(true),
  costCents: z.number().int().nonnegative().nullable().default(0),
  estimatedGapCents: z.number().int().nonnegative().default(0),
});

export const MonthlyUsageCoverageInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  actorId: ActorIdSchema,
  cycleLabel: z.string().min(4).max(64),
  cycleStartDate: IsoDateSchema,
  currentDate: IsoDateSchema.nullable().default(null),
  asOfTimestamp: IsoTimestampSchema,
  earlyWindowDays: z.literal(8).default(8),
  lateWindowDays: z.literal(22).default(22),
  syntheticOnly: z.literal(true),
  records: z.array(MonthlyTelemetryRecordSchema),
});

export type MonthlyTelemetryRecord = z.infer<typeof MonthlyTelemetryRecordSchema>;
export type MonthlyUsageCoverageInput = z.input<
  typeof MonthlyUsageCoverageInputSchema
>;

export type DailyCoverageState =
  | 'covered_with_activity'
  | 'covered_no_activity'
  | 'missing_coverage'
  | 'current_day_in_progress';

export interface DailyUsageCoverageRow {
  date: string;
  dayIndex: number;
  windowSegment: 'early_8d' | 'late_22d';
  coverageState: DailyCoverageState;
  isCurrentDayInProgress: boolean;
  asOfTimestamp: string | null;
  userInputSignals: number;
  workItemCount: number;
  subtaskCount: number;
  dispatchCount: number;
  tokenCount: number;
  knownCostCents: number;
  unknownCostEventCount: number;
  coverageGapCents: number;
  backgroundHealthEventCount: number;
  traceableMirrorKeys: string[];
  dedupedMirrorCount: number;
}

export interface MonthlyWindowSegmentSummary {
  segment: 'early_8d' | 'late_22d';
  dayCount: 8 | 22;
  startDate: string;
  endDate: string;
  coveredWithActivityDays: number;
  coveredNoActivityDays: number;
  missingCoverageDays: number;
  inProgressDays: number;
  knownCostCents: number;
  unknownCostEventCount: number;
  coverageGapCents: number;
  backgroundHealthEventCount: number;
}

export interface ModelCostRankingItem {
  modelName: string;
  rank: number;
  knownCostCents: number;
  tokenCount: number;
  dispatchCount: number;
}

export interface HiddenUnknownCostModel {
  modelName: string;
  knownCostCents: number;
  unknownCostEventCount: number;
  reason: string;
}

export interface MonthlyUsageCoverageResult {
  usId: 'US-163';
  reportId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  cycleLabel: string;
  cycleStartDate: string;
  cycleEndDate: string;
  asOfTimestamp: string;
  syntheticOnly: true;
  earlyWindowDays: 8;
  lateWindowDays: 22;
  backgroundHealthExcludedFromCoverage: true;
  unknownCostRankHidden: true;
  unknownNeverRankedAsZeroOrCheap: true;
  comparableIntervalOnly: true;
  extrapolatedRankingForbidden: boolean;
  coverageComplete: boolean;
  coveredWithActivityDayCount: number;
  coveredNoActivityDayCount: number;
  missingCoverageDayCount: number;
  inProgressDayCount: number;
  totalBackgroundHealthEventCount: number;
  totalKnownCostCents: number;
  totalUnknownCostEventCount: number;
  totalCoverageGapCents: number;
  earlyWindow: MonthlyWindowSegmentSummary;
  lateWindow: MonthlyWindowSegmentSummary;
  dailyRows: DailyUsageCoverageRow[];
  costRanking: ModelCostRankingItem[];
  hiddenUnknownCostModels: HiddenUnknownCostModel[];
  contractReport: BillingCycleReport;
}

const BACKGROUND_HEALTH_KINDS = new Set<MonthlyTelemetryRecord['eventKind']>([
  'background_health_check',
  'heartbeat',
  'daemon_probe',
]);

export function buildMonthlyUsageCoverageReport(
  rawInput: MonthlyUsageCoverageInput,
): MonthlyUsageCoverageResult {
  const input = MonthlyUsageCoverageInputSchema.parse(rawInput);

  // Build exact 30-day calendar (8-day early window + 22-day late window)
  const dates: string[] = [];
  for (let i = 0; i < 30; i += 1) {
    dates.push(addUtcDays(input.cycleStartDate, i));
  }
  const dateSet = new Set(dates);
  const cycleEndDate = dates[29]!;

  // Deduplicate same-source mirror records per (date, sourceId, logicalEventId)
  interface DedupedEvent {
    record: MonthlyTelemetryRecord;
    mirrorKeys: string[];
    dedupedMirrorCount: number;
  }

  const eventGroups = new Map<string, MonthlyTelemetryRecord[]>();
  const sortedRecords = [...input.records].sort((a, b) => {
    const dCmp = a.date.localeCompare(b.date);
    if (dCmp !== 0) return dCmp;
    const sCmp = a.sourceId.localeCompare(b.sourceId);
    if (sCmp !== 0) return sCmp;
    const idCmp = a.logicalEventId.localeCompare(b.logicalEventId);
    if (idCmp !== 0) return idCmp;
    return a.mirrorKey.localeCompare(b.mirrorKey);
  });

  for (const rec of sortedRecords) {
    if (!dateSet.has(rec.date)) continue;
    const key = `${rec.date}::${rec.sourceId}::${rec.logicalEventId}`;
    const arr = eventGroups.get(key) ?? [];
    arr.push(rec);
    eventGroups.set(key, arr);
  }

  const eventsByDate = new Map<string, DedupedEvent[]>();
  for (const group of eventGroups.values()) {
    const primary = group[0]!;
    const mirrorKeys = Array.from(new Set(group.map((g) => g.mirrorKey))).sort(
      (a, b) => a.localeCompare(b),
    );
    const list = eventsByDate.get(primary.date) ?? [];
    list.push({
      record: primary,
      mirrorKeys,
      dedupedMirrorCount: Math.max(0, group.length - 1),
    });
    eventsByDate.set(primary.date, list);
  }

  const dailyRows: DailyUsageCoverageRow[] = [];
  const modelAgg = new Map<
    string,
    {
      knownCostCents: number;
      unknownCostEventCount: number;
      tokenCount: number;
      dispatchCount: number;
    }
  >();

  for (let idx = 0; idx < dates.length; idx += 1) {
    const date = dates[idx]!;
    const windowSegment: 'early_8d' | 'late_22d' = idx < 8 ? 'early_8d' : 'late_22d';
    const dayEvents = eventsByDate.get(date) ?? [];
    const isCurrentDay = input.currentDate !== null && date === input.currentDate;

    let hasUserActivity = false;
    let hasUserIdleCoverage = false;
    let userInputSignals = 0;
    let workItemCount = 0;
    let subtaskCount = 0;
    let dispatchCount = 0;
    let tokenCount = 0;
    let knownCostCents = 0;
    let unknownCostEventCount = 0;
    let coverageGapCents = 0;
    let backgroundHealthEventCount = 0;
    let dedupedMirrorCount = 0;
    const mirrorKeySet = new Set<string>();

    for (const ev of dayEvents) {
      const r = ev.record;
      for (const mk of ev.mirrorKeys) mirrorKeySet.add(mk);
      dedupedMirrorCount += ev.dedupedMirrorCount;

      if (BACKGROUND_HEALTH_KINDS.has(r.eventKind)) {
        // STRICT INVARIANT: Background health events NEVER pad user coverage!
        backgroundHealthEventCount += 1;
        continue;
      }

      if (r.eventKind === 'user_coverage_confirmed_idle') {
        hasUserIdleCoverage = true;
        continue;
      }

      // user_activity
      hasUserActivity = true;
      userInputSignals += r.userInputSignals;
      workItemCount += r.workItemCount;
      subtaskCount += r.subtaskCount;
      dispatchCount += r.dispatchCount;
      tokenCount += r.tokenCount;
      coverageGapCents += r.estimatedGapCents;

      const isKnownCost = r.costKnown && r.costCents !== null;
      if (isKnownCost && r.costCents !== null) {
        knownCostCents += r.costCents;
      } else {
        unknownCostEventCount += 1;
      }

      if (r.modelName) {
        let ma = modelAgg.get(r.modelName);
        if (!ma) {
          ma = {
            knownCostCents: 0,
            unknownCostEventCount: 0,
            tokenCount: 0,
            dispatchCount: 0,
          };
          modelAgg.set(r.modelName, ma);
        }
        ma.tokenCount += r.tokenCount;
        ma.dispatchCount += r.dispatchCount;
        if (isKnownCost && r.costCents !== null) {
          ma.knownCostCents += r.costCents;
        } else {
          ma.unknownCostEventCount += 1;
        }
      }
    }

    let coverageState: DailyCoverageState;
    if (isCurrentDay) {
      coverageState = 'current_day_in_progress';
    } else if (hasUserActivity) {
      coverageState = 'covered_with_activity';
    } else if (hasUserIdleCoverage) {
      coverageState = 'covered_no_activity';
    } else {
      coverageState = 'missing_coverage';
    }

    dailyRows.push({
      date,
      dayIndex: idx,
      windowSegment,
      coverageState,
      isCurrentDayInProgress: isCurrentDay,
      asOfTimestamp: isCurrentDay ? input.asOfTimestamp : null,
      userInputSignals,
      workItemCount,
      subtaskCount,
      dispatchCount,
      tokenCount,
      knownCostCents,
      unknownCostEventCount,
      coverageGapCents,
      backgroundHealthEventCount,
      traceableMirrorKeys: Array.from(mirrorKeySet).sort((a, b) => a.localeCompare(b)),
      dedupedMirrorCount,
    });
  }

  const summarizeSegment = (
    segment: 'early_8d' | 'late_22d',
    dayCount: 8 | 22,
  ): MonthlyWindowSegmentSummary => {
    const rows = dailyRows.filter((r) => r.windowSegment === segment);
    return {
      segment,
      dayCount,
      startDate: rows[0]!.date,
      endDate: rows[rows.length - 1]!.date,
      coveredWithActivityDays: rows.filter(
        (r) => r.coverageState === 'covered_with_activity',
      ).length,
      coveredNoActivityDays: rows.filter(
        (r) => r.coverageState === 'covered_no_activity',
      ).length,
      missingCoverageDays: rows.filter(
        (r) => r.coverageState === 'missing_coverage',
      ).length,
      inProgressDays: rows.filter(
        (r) => r.coverageState === 'current_day_in_progress',
      ).length,
      knownCostCents: rows.reduce((s, r) => s + r.knownCostCents, 0),
      unknownCostEventCount: rows.reduce((s, r) => s + r.unknownCostEventCount, 0),
      coverageGapCents: rows.reduce((s, r) => s + r.coverageGapCents, 0),
      backgroundHealthEventCount: rows.reduce(
        (s, r) => s + r.backgroundHealthEventCount,
        0,
      ),
    };
  };

  const earlyWindow = summarizeSegment('early_8d', 8);
  const lateWindow = summarizeSegment('late_22d', 22);

  const coveredWithActivityDayCount =
    earlyWindow.coveredWithActivityDays + lateWindow.coveredWithActivityDays;
  const coveredNoActivityDayCount =
    earlyWindow.coveredNoActivityDays + lateWindow.coveredNoActivityDays;
  const missingCoverageDayCount =
    earlyWindow.missingCoverageDays + lateWindow.missingCoverageDays;
  const inProgressDayCount = earlyWindow.inProgressDays + lateWindow.inProgressDays;
  const totalBackgroundHealthEventCount =
    earlyWindow.backgroundHealthEventCount + lateWindow.backgroundHealthEventCount;
  const totalKnownCostCents =
    earlyWindow.knownCostCents + lateWindow.knownCostCents;
  const totalUnknownCostEventCount =
    earlyWindow.unknownCostEventCount + lateWindow.unknownCostEventCount;
  const totalCoverageGapCents =
    earlyWindow.coverageGapCents + lateWindow.coverageGapCents;

  const coverageComplete = missingCoverageDayCount === 0;
  const extrapolatedRankingForbidden = !coverageComplete;

  // NEVER rank unknown-cost models as cheap or zero!
  const hiddenUnknownCostModels: HiddenUnknownCostModel[] = [];
  const rankableModels: Array<{
    modelName: string;
    knownCostCents: number;
    tokenCount: number;
    dispatchCount: number;
  }> = [];

  for (const [modelName, agg] of modelAgg.entries()) {
    if (agg.unknownCostEventCount > 0) {
      hiddenUnknownCostModels.push({
        modelName,
        knownCostCents: agg.knownCostCents,
        unknownCostEventCount: agg.unknownCostEventCount,
        reason: `存在 ${agg.unknownCostEventCount} 笔未知费用记录，禁止按 0 元或低价参与费用排行`,
      });
    } else if (!extrapolatedRankingForbidden) {
      rankableModels.push({
        modelName,
        knownCostCents: agg.knownCostCents,
        tokenCount: agg.tokenCount,
        dispatchCount: agg.dispatchCount,
      });
    } else {
      // Incomplete coverage: do NOT extrapolate full-month rankings!
      hiddenUnknownCostModels.push({
        modelName,
        knownCostCents: agg.knownCostCents,
        unknownCostEventCount: 0,
        reason: `30天区间存在 ${missingCoverageDayCount} 天覆盖缺口，禁止外推月度排行（仅汇报可比覆盖区间实测）`,
      });
    }
  }

  hiddenUnknownCostModels.sort((a, b) => a.modelName.localeCompare(b.modelName));
  rankableModels.sort((a, b) => {
    if (b.knownCostCents !== a.knownCostCents) {
      return b.knownCostCents - a.knownCostCents;
    }
    return a.modelName.localeCompare(b.modelName);
  });

  const costRanking: ModelCostRankingItem[] = rankableModels.map((m, idx) => ({
    ...m,
    rank: idx + 1,
  }));

  const reportId = deterministicId(
    'bcr_mo',
    `${input.tenantId}:${input.projectId}:${input.cycleLabel}:${input.cycleStartDate}`,
  );

  const contractReport = BillingCycleReportSchema.parse({
    reportId,
    tenantId: input.tenantId,
    periodKind: 'monthly',
    earlyWindowDays: 8,
    lateWindowDays: 22,
    knownActualPaidCents: totalKnownCostCents,
    unknownCostItemCount: totalUnknownCostEventCount,
    unknownCostRankHidden: true,
    coverageGapCents: totalCoverageGapCents,
    autoRenewEnabled: false,
    generatedAt: input.asOfTimestamp,
  });

  return {
    usId: 'US-163',
    reportId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    cycleLabel: input.cycleLabel,
    cycleStartDate: input.cycleStartDate,
    cycleEndDate,
    asOfTimestamp: input.asOfTimestamp,
    syntheticOnly: true,
    earlyWindowDays: 8,
    lateWindowDays: 22,
    backgroundHealthExcludedFromCoverage: true,
    unknownCostRankHidden: true,
    unknownNeverRankedAsZeroOrCheap: true,
    comparableIntervalOnly: true,
    extrapolatedRankingForbidden,
    coverageComplete,
    coveredWithActivityDayCount,
    coveredNoActivityDayCount,
    missingCoverageDayCount,
    inProgressDayCount,
    totalBackgroundHealthEventCount,
    totalKnownCostCents,
    totalUnknownCostEventCount,
    totalCoverageGapCents,
    earlyWindow,
    lateWindow,
    dailyRows,
    costRanking,
    hiddenUnknownCostModels,
    contractReport,
  };
}

/* ==========================================================================
 * Stateful Tenant-Isolated P8/L2 Billing Audit Service
 * ========================================================================== */

export class BillingP8L2Service {
  private readonly versionByTenant = new Map<string, number>();
  private readonly weeklyReportsByTenant = new Map<
    string,
    WeeklySubscriptionReconcileResult[]
  >();
  private readonly splitRunsByTenant = new Map<
    string,
    CrossPeriodSplitAccountingResult[]
  >();
  private readonly monthlyReportsByTenant = new Map<
    string,
    MonthlyUsageCoverageResult[]
  >();

  getTenantVersion(tenantId: string): number {
    return this.versionByTenant.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.versionByTenant.set(tenantId, next);
    return next;
  }

  runWeeklyReconciliation(input: WeeklySubscriptionReconcileInput): {
    result: WeeklySubscriptionReconcileResult;
    version: number;
  } {
    const result = reconcileWeeklySubscriptions(input);
    const list = this.weeklyReportsByTenant.get(result.tenantId) ?? [];
    list.push(result);
    this.weeklyReportsByTenant.set(result.tenantId, list);
    const version = this.bumpTenantVersion(result.tenantId);
    return { result, version };
  }

  runSplitAccounting(input: CrossPeriodSplitAccountingInput): {
    result: CrossPeriodSplitAccountingResult;
    version: number;
  } {
    const result = reconcileCrossPeriodSplitAccounting(input);
    const list = this.splitRunsByTenant.get(result.tenantId) ?? [];
    list.push(result);
    this.splitRunsByTenant.set(result.tenantId, list);
    const version = this.bumpTenantVersion(result.tenantId);
    return { result, version };
  }

  runMonthlyCoverage(input: MonthlyUsageCoverageInput): {
    result: MonthlyUsageCoverageResult;
    version: number;
  } {
    const result = buildMonthlyUsageCoverageReport(input);
    const list = this.monthlyReportsByTenant.get(result.tenantId) ?? [];
    list.push(result);
    this.monthlyReportsByTenant.set(result.tenantId, list);
    const version = this.bumpTenantVersion(result.tenantId);
    return { result, version };
  }

  listWeeklyReports(tenantId: string): WeeklySubscriptionReconcileResult[] {
    return [...(this.weeklyReportsByTenant.get(tenantId) ?? [])];
  }

  listSplitAccountingRuns(tenantId: string): CrossPeriodSplitAccountingResult[] {
    return [...(this.splitRunsByTenant.get(tenantId) ?? [])];
  }

  listMonthlyReports(tenantId: string): MonthlyUsageCoverageResult[] {
    return [...(this.monthlyReportsByTenant.get(tenantId) ?? [])];
  }
}

declare global {
  var __opcorbitBillingP8L2Service: BillingP8L2Service | undefined;
}

export function getBillingP8L2Service(): BillingP8L2Service {
  if (!globalThis.__opcorbitBillingP8L2Service) {
    globalThis.__opcorbitBillingP8L2Service = new BillingP8L2Service();
  }
  return globalThis.__opcorbitBillingP8L2Service;
}

export function resetBillingP8L2Service(): BillingP8L2Service {
  const fresh = new BillingP8L2Service();
  globalThis.__opcorbitBillingP8L2Service = fresh;
  return fresh;
}
