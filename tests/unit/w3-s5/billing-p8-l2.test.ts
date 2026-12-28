import { describe, expect, it } from 'vitest';
import {
  BillingCycleReportSchema,
  ExtendedLifecycleOptRecordSchema,
} from '@contracts/extended-w3';
import {
  buildMonthlyUsageCoverageReport,
  reconcileCrossPeriodSplitAccounting,
  reconcileWeeklySubscriptions,
} from '@/domain/reconciliation/billing-p8-l2';

const TENANT = 'tenant_synth_001';
const PROJECT = 'proj_synth_pilot_a';
const ACTOR = 'single_sme_owner';

describe('Wave 3 Slot 5 — P8 & L2 Billing Reconciliation Domain (US-155, US-156, US-163)', () => {
  describe('US-155: Weekly subscription reconciliation', () => {
    it('deduplicates cross-month identical receipts strictly once, excludes failed charges, separates renewal date vs actual charge, and enforces zero auto-renew', () => {
      const result = reconcileWeeklySubscriptions({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        weekLabel: '2026-W52',
        windowStartDate: '2026-12-21',
        windowEndDate: '2026-12-27',
        syntheticOnly: true,
        expectedSources: ['src_stripe_mirror', 'src_alipay_mirror'],
        observedSources: ['src_stripe_mirror', 'src_alipay_mirror'],
        subscriptions: [
          {
            subscriptionId: 'sub_codex_pro',
            providerName: 'OpenAI',
            planName: 'Codex Pro',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'USD',
            billingPeriod: '2026-12',
            expectedAmountCents: 2000,
            previousAmountCents: 2000,
            renewalDueAt: '2026-12-01T00:00:00.000Z',
            autoRenewEnabled: false,
          },
          {
            subscriptionId: 'sub_claude_team',
            providerName: 'Anthropic',
            planName: 'Claude Team',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'USD',
            billingPeriod: '2026-12',
            expectedAmountCents: 3000,
            previousAmountCents: 2500,
            renewalDueAt: '2026-12-20T00:00:00.000Z',
            autoRenewEnabled: false,
          },
          {
            subscriptionId: 'sub_domestic_ai',
            providerName: '国内模型平台',
            planName: '企业订阅',
            payerEntity: 'OpcOrbit-SZ-Sub',
            currency: 'CNY',
            billingPeriod: '2026-12',
            expectedAmountCents: 19900,
            previousAmountCents: 19900,
            renewalDueAt: '2026-12-22T00:00:00.000Z',
            autoRenewEnabled: false,
          },
        ],
        receipts: [
          // Identical transaction appearing across 2026-11 AND 2026-12 extracts -> MUST count strictly ONCE!
          {
            receiptId: 'rcpt_nov_copy',
            originalTransactionId: 'tx_codex_cross_month_01',
            subscriptionId: 'sub_codex_pro',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'USD',
            observedBillingPeriod: '2026-11',
            sourceId: 'src_stripe_mirror',
            status: 'charged',
            amountCents: 2000,
            costKnown: true,
            actualChargedAt: '2026-11-30T23:58:00.000Z',
            observedAt: '2026-11-30T23:59:00.000Z',
          },
          {
            receiptId: 'rcpt_dec_copy',
            originalTransactionId: 'tx_codex_cross_month_01',
            subscriptionId: 'sub_codex_pro',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'USD',
            observedBillingPeriod: '2026-12',
            sourceId: 'src_stripe_mirror',
            status: 'charged',
            amountCents: 2000,
            costKnown: true,
            actualChargedAt: '2026-11-30T23:58:00.000Z',
            observedAt: '2026-12-01T00:05:00.000Z',
          },
          // Failed charge -> MUST NOT count toward actualPaidCents!
          {
            receiptId: 'rcpt_failed_01',
            originalTransactionId: 'tx_domestic_failed_01',
            subscriptionId: 'sub_domestic_ai',
            payerEntity: 'OpcOrbit-SZ-Sub',
            currency: 'CNY',
            observedBillingPeriod: '2026-12',
            sourceId: 'src_alipay_mirror',
            status: 'failed',
            amountCents: 19900,
            costKnown: true,
            actualChargedAt: null,
            observedAt: '2026-12-22T08:00:00.000Z',
          },
        ],
        generatedAt: '2026-12-27T12:00:00.000Z',
      });

      expect(result.usId).toBe('US-155');
      expect(result.syntheticOnly).toBe(true);
      expect(result.realAccountQueried).toBe(false);
      expect(result.autoRenewEnabled).toBe(false);
      expect(result.autoRenewTriggered).toBe(false);
      expect(result.failedChargesExcludedFromPaid).toBe(true);
      expect(result.expiryDoesNotImplyRenewed).toBe(true);

      // Cross-month duplicate collapsed to strictly 1 counted receipt
      expect(result.rawReceiptCount).toBe(3);
      expect(result.dedupedReceiptCount).toBe(2);
      expect(result.crossMonthDuplicatesCollapsed).toBe(1);
      expect(result.totalActualPaidCents).toBe(2000);
      expect(result.totalFailedChargeCents).toBe(19900);

      const codexReceipt = result.dedupedReceipts.find(
        (r) => r.originalTransactionId === 'tx_codex_cross_month_01',
      );
      expect(codexReceipt?.countedOnce).toBe(true);
      expect(codexReceipt?.crossedMonthBoundary).toBe(true);
      expect(codexReceipt?.observedBillingPeriods).toEqual(['2026-11', '2026-12']);

      // Renewal due reached without charge NEVER implies renewed
      const claudeSub = result.subscriptionItems.find(
        (s) => s.subscriptionId === 'sub_claude_team',
      );
      expect(claudeSub?.chargeStatus).toBe('renewal_due_unpaid');
      expect(claudeSub?.actualChargedAt).toBeNull();
      expect(claudeSub?.actualChargedCents).toBe(0);
      expect(claudeSub?.expiryDoesNotImplyRenewed).toBe(true);
      expect(claudeSub?.autoRenewEnabled).toBe(false);

      // Failed charge subscription stays failed_charge_only
      const domesticSub = result.subscriptionItems.find(
        (s) => s.subscriptionId === 'sub_domestic_ai',
      );
      expect(domesticSub?.chargeStatus).toBe('failed_charge_only');
      expect(domesticSub?.actualChargedCents).toBe(0);

      // Separate payer/currency groups preserved
      expect(result.payerCurrencyGroups.length).toBeGreaterThanOrEqual(2);
      expect(result.quietCloseEligible).toBe(false);
      expect(result.closureStatus).toBe('action_required');

      // Contract report validates cleanly
      expect(() => BillingCycleReportSchema.parse(result.contractReport)).not.toThrow();
      expect(result.contractReport.autoRenewEnabled).toBe(false);
      expect(result.contractReport.unknownCostRankHidden).toBe(true);
    });

    it('allows quiet close ONLY when all expected sources are complete and there are zero changes/todos/failures', () => {
      const quiet = reconcileWeeklySubscriptions({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        weekLabel: '2026-W52',
        windowStartDate: '2026-12-21',
        windowEndDate: '2026-12-27',
        syntheticOnly: true,
        expectedSources: ['src_a', 'src_b'],
        observedSources: ['src_a', 'src_b'],
        subscriptions: [
          {
            subscriptionId: 'sub_stable',
            providerName: 'StableAI',
            planName: 'Team',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'CNY',
            billingPeriod: '2026-12',
            expectedAmountCents: 10000,
            previousAmountCents: 10000,
            renewalDueAt: '2027-01-05T00:00:00.000Z',
            autoRenewEnabled: false,
          },
        ],
        receipts: [
          {
            receiptId: 'rcpt_stable_1',
            originalTransactionId: 'tx_stable_1',
            subscriptionId: 'sub_stable',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'CNY',
            observedBillingPeriod: '2026-12',
            sourceId: 'src_a',
            status: 'charged',
            amountCents: 10000,
            costKnown: true,
            actualChargedAt: '2026-12-05T02:00:00.000Z',
            observedAt: '2026-12-05T02:05:00.000Z',
          },
        ],
        generatedAt: '2026-12-27T12:00:00.000Z',
      });

      expect(quiet.sourcesComplete).toBe(true);
      expect(quiet.quietCloseEligible).toBe(true);
      expect(quiet.closureStatus).toBe('quiet_closed');

      // Missing a single expected source immediately blocks quiet close!
      const missingSrc = reconcileWeeklySubscriptions({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        weekLabel: '2026-W52',
        windowStartDate: '2026-12-21',
        windowEndDate: '2026-12-27',
        syntheticOnly: true,
        expectedSources: ['src_a', 'src_b'],
        observedSources: ['src_a'],
        subscriptions: [],
        receipts: [],
        generatedAt: '2026-12-27T12:00:00.000Z',
      });

      expect(missingSrc.sourcesComplete).toBe(false);
      expect(missingSrc.missingSources).toEqual(['src_b']);
      expect(missingSrc.quietCloseEligible).toBe(false);
      expect(missingSrc.closureStatus).toBe('action_required');
    });
  });

  describe('US-156: Cross-period split accounting', () => {
    it('separates subscription vs PAYG vs model breakdown, matches 28-3=25 net with reserved 4 & unmatched separate, and is 100% order-independent without double-reversing', () => {
      const charges = [
        // Subscription 10元 (1000 cents), duplicated across 2026-11 and 2026-12
        {
          receiptKey: 'rk_sub_nov',
          originalTransactionId: 'tx_sub_1000',
          category: 'subscription' as const,
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          originalBillingPeriod: '2026-11',
          observedInPeriod: '2026-11',
          postingStatus: 'settled' as const,
          amountCents: 1000,
          observedAt: '2026-11-30T23:55:00.000Z',
        },
        {
          receiptKey: 'rk_sub_dec_dup',
          originalTransactionId: 'tx_sub_1000',
          category: 'subscription' as const,
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          originalBillingPeriod: '2026-11',
          observedInPeriod: '2026-12',
          postingStatus: 'settled' as const,
          amountCents: 1000,
          observedAt: '2026-12-01T00:05:00.000Z',
        },
        // PAYG invoice 18元 (1800 cents) -> total settled paid = 28元 (2800 cents)
        {
          receiptKey: 'rk_payg_1800',
          originalTransactionId: 'tx_payg_1800',
          category: 'payg' as const,
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          originalBillingPeriod: '2026-12',
          observedInPeriod: '2026-12',
          postingStatus: 'settled' as const,
          amountCents: 1800,
          modelName: 'gemini-3-pro',
          inputTokens: 120000,
          outputTokens: 30000,
          observedAt: '2026-12-10T10:00:00.000Z',
        },
        // Model usage breakdown linked to tx_payg_1800 -> explains model breakdown WITHOUT double-counting headline paid!
        {
          receiptKey: 'rk_model_attr_01',
          originalTransactionId: 'tx_model_breakdown_01',
          category: 'model_usage' as const,
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          originalBillingPeriod: '2026-12',
          observedInPeriod: '2026-12',
          postingStatus: 'settled' as const,
          amountCents: 1800,
          modelName: 'gemini-3-pro',
          linkedPaygTransactionId: 'tx_payg_1800',
          inputTokens: 120000,
          outputTokens: 30000,
          observedAt: '2026-12-10T10:01:00.000Z',
        },
        // Reserved 4元 (400 cents) -> strictly separate in pending!
        {
          receiptKey: 'rk_res_400',
          originalTransactionId: 'tx_reserved_400',
          category: 'payg' as const,
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          originalBillingPeriod: '2026-12',
          observedInPeriod: '2026-12',
          postingStatus: 'reserved' as const,
          amountCents: 400,
          observedAt: '2026-12-27T11:00:00.000Z',
        },
        // Unmatched request -> strictly separate in pending!
        {
          receiptKey: 'rk_unm_01',
          originalTransactionId: 'tx_unmatched_req_01',
          category: 'model_usage' as const,
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          originalBillingPeriod: '2026-12',
          observedInPeriod: '2026-12',
          postingStatus: 'unmatched_request' as const,
          amountCents: null,
          modelName: 'qwen3-max',
          pendingReason: '供应商账单尚未回传该请求号',
          observedAt: '2026-12-27T11:30:00.000Z',
        },
      ];

      // Partial refund of 3元 (300 cents) arriving TWICE across periods -> must NOT double-reverse!
      const refunds = [
        {
          refundId: 'ref_partial_300',
          originalTransactionId: 'tx_payg_1800',
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          originalBillingPeriod: '2026-12',
          observedInPeriod: '2026-12',
          refundAmountCents: 300,
          postingStatus: 'settled' as const,
          observedAt: '2026-12-12T09:00:00.000Z',
        },
        {
          refundId: 'ref_partial_300',
          originalTransactionId: 'tx_payg_1800',
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          originalBillingPeriod: '2026-12',
          observedInPeriod: '2027-01',
          refundAmountCents: 300,
          postingStatus: 'settled' as const,
          observedAt: '2027-01-01T00:10:00.000Z',
        },
      ];

      const ordered = reconcileCrossPeriodSplitAccounting({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        reconciliationPeriod: '2026-12',
        syntheticOnly: true,
        charges,
        refunds,
        generatedAt: '2026-12-27T12:00:00.000Z',
      });

      // Exact reversed / out-of-order inputs MUST converge identically!
      const reversed = reconcileCrossPeriodSplitAccounting({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        reconciliationPeriod: '2026-12',
        syntheticOnly: true,
        charges: [...charges].reverse(),
        refunds: [...refunds].reverse(),
        generatedAt: '2026-12-27T12:00:00.000Z',
      });

      expect(ordered).toEqual(reversed);

      // Exact RC8 US-156 numbers: Paid 28元 (2800), Refund 3元 (300), Known Net 25元 (2500), Reserved 4元 (400), Unmatched 1
      expect(ordered.totalActualPaidCents).toBe(2800);
      expect(ordered.totalSettledRefundCents).toBe(300);
      expect(ordered.knownNetSpendCents).toBe(2500);
      expect(ordered.totalReservedCents).toBe(400);
      expect(ordered.unmatchedRequestCount).toBe(1);

      expect(ordered.duplicateChargesCollapsed).toBe(1);
      expect(ordered.duplicateRefundsCollapsed).toBe(1);
      expect(ordered.doubleReversalPrevented).toBe(true);
      expect(ordered.reconciledSeparatedFromPending).toBe(true);

      // Subscription vs PAYG vs model breakdown cleanly separated
      expect(ordered.subscriptionBucket.actualPaidCents).toBe(1000);
      expect(ordered.paygBucket.actualPaidCents).toBe(1800);
      expect(ordered.paygBucket.refundCents).toBe(300);
      expect(ordered.paygBucket.knownNetSpendCents).toBe(1500);
      expect(ordered.paygBucket.reservedCents).toBe(400);
      expect(ordered.modelBreakdown.length).toBeGreaterThanOrEqual(2);

      // Reconciled vs pending strictly separate
      expect(ordered.reconciledEntries.every((e) => e.settledPaidCents >= 0)).toBe(true);
      expect(
        ordered.pendingEntries.some((p) => p.originalTransactionId === 'tx_reserved_400'),
      ).toBe(true);
      expect(
        ordered.pendingEntries.some((p) => p.originalTransactionId === 'tx_unmatched_req_01'),
      ).toBe(true);

      expect(() => ExtendedLifecycleOptRecordSchema.parse(ordered.l2Record)).not.toThrow();
    });

    it('quarantines orphan out-of-order refunds and over-refunds into pending without corrupting net spend', () => {
      const res = reconcileCrossPeriodSplitAccounting({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        reconciliationPeriod: '2026-12',
        syntheticOnly: true,
        charges: [
          {
            receiptKey: 'rk_payg_500',
            originalTransactionId: 'tx_payg_500',
            category: 'payg',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'CNY',
            originalBillingPeriod: '2026-12',
            observedInPeriod: '2026-12',
            postingStatus: 'settled',
            amountCents: 500,
            observedAt: '2026-12-15T10:00:00.000Z',
          },
        ],
        refunds: [
          // Orphan refund arriving before its original charge exists
          {
            refundId: 'ref_orphan_01',
            originalTransactionId: 'tx_not_arrived_yet',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'CNY',
            originalBillingPeriod: '2026-12',
            observedInPeriod: '2026-12',
            refundAmountCents: 200,
            postingStatus: 'settled',
            observedAt: '2026-12-15T11:00:00.000Z',
          },
          // Over-refund exceeding original 500 cents -> caps applied at 500 and flags 200 overflow
          {
            refundId: 'ref_over_700',
            originalTransactionId: 'tx_payg_500',
            payerEntity: 'OpcOrbit-CN-HQ',
            currency: 'CNY',
            originalBillingPeriod: '2026-12',
            observedInPeriod: '2026-12',
            refundAmountCents: 700,
            postingStatus: 'settled',
            observedAt: '2026-12-16T11:00:00.000Z',
          },
        ],
        generatedAt: '2026-12-27T12:00:00.000Z',
      });

      // Net spend MUST NOT go negative from double-reversal or orphan refund!
      expect(res.totalActualPaidCents).toBe(500);
      expect(res.totalSettledRefundCents).toBe(500);
      expect(res.knownNetSpendCents).toBe(0);
      expect(
        res.pendingEntries.some((p) => p.status === 'refund_awaiting_original_charge'),
      ).toBe(true);
      expect(
        res.pendingEntries.some((p) => p.status === 'refund_exceeds_original_charge'),
      ).toBe(true);
    });
  });

  describe('US-163: Monthly usage & coverage gap (8-day / 22-day split)', () => {
    it('splits 8-day vs 22-day cleanly, excludes background health events from user coverage, hides unknown-cost rankings, and marks current day in-progress', () => {
      const report = buildMonthlyUsageCoverageReport({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        cycleLabel: '2026-12',
        cycleStartDate: '2026-11-28',
        currentDate: '2026-12-27',
        asOfTimestamp: '2026-12-27T16:30:00.000Z',
        syntheticOnly: true,
        records: [
          // Day 0 (early 8d): user activity + duplicate same-source mirror
          {
            logicalEventId: 'ev_day0_1',
            mirrorKey: 'm_day0_a',
            sourceId: 'src_ledger',
            date: '2026-11-28',
            eventKind: 'user_activity',
            userInputSignals: 3,
            workItemCount: 1,
            subtaskCount: 2,
            dispatchCount: 1,
            modelName: 'gemini-3-pro',
            tokenCount: 5000,
            costKnown: true,
            costCents: 120,
            estimatedGapCents: 0,
          },
          {
            logicalEventId: 'ev_day0_1',
            mirrorKey: 'm_day0_b_dup',
            sourceId: 'src_ledger',
            date: '2026-11-28',
            eventKind: 'user_activity',
            userInputSignals: 3,
            workItemCount: 1,
            subtaskCount: 2,
            dispatchCount: 1,
            modelName: 'gemini-3-pro',
            tokenCount: 5000,
            costKnown: true,
            costCents: 120,
            estimatedGapCents: 0,
          },
          // Day 1 (early 8d): explicitly confirmed idle coverage (covered_no_activity)
          {
            logicalEventId: 'ev_day1_idle',
            mirrorKey: 'm_day1_idle',
            sourceId: 'src_telemetry',
            date: '2026-11-29',
            eventKind: 'user_coverage_confirmed_idle',
            userInputSignals: 0,
            workItemCount: 0,
            subtaskCount: 0,
            dispatchCount: 0,
            modelName: null,
            tokenCount: 0,
            costKnown: true,
            costCents: 0,
            estimatedGapCents: 0,
          },
          // Day 2 (early 8d): ONLY background health checks -> MUST stay missing_coverage!
          {
            logicalEventId: 'ev_day2_hb',
            mirrorKey: 'm_day2_hb',
            sourceId: 'src_daemon',
            date: '2026-11-30',
            eventKind: 'background_health_check',
            userInputSignals: 0,
            workItemCount: 0,
            subtaskCount: 0,
            dispatchCount: 0,
            modelName: null,
            tokenCount: 0,
            costKnown: true,
            costCents: 0,
            estimatedGapCents: 0,
          },
          {
            logicalEventId: 'ev_day2_probe',
            mirrorKey: 'm_day2_probe',
            sourceId: 'src_daemon',
            date: '2026-11-30',
            eventKind: 'daemon_probe',
            userInputSignals: 0,
            workItemCount: 0,
            subtaskCount: 0,
            dispatchCount: 0,
            modelName: null,
            tokenCount: 0,
            costKnown: true,
            costCents: 0,
            estimatedGapCents: 0,
          },
          // Day 10 (late 22d): unknown-cost model call -> MUST NEVER be ranked as 0 or cheapest!
          {
            logicalEventId: 'ev_day10_unk',
            mirrorKey: 'm_day10_unk',
            sourceId: 'src_byos',
            date: '2026-12-08',
            eventKind: 'user_activity',
            userInputSignals: 2,
            workItemCount: 1,
            subtaskCount: 1,
            dispatchCount: 1,
            modelName: 'byos-subscription-unknown',
            tokenCount: 8000,
            costKnown: false,
            costCents: null,
            estimatedGapCents: 350,
          },
        ],
      });

      expect(report.usId).toBe('US-163');
      expect(report.dailyRows).toHaveLength(30);
      expect(report.earlyWindowDays).toBe(8);
      expect(report.lateWindowDays).toBe(22);
      expect(report.earlyWindow.dayCount).toBe(8);
      expect(report.lateWindow.dayCount).toBe(22);

      // Day 0 deduped same-source mirror (not double-counted) with traceable keys
      const day0 = report.dailyRows[0]!;
      expect(day0.coverageState).toBe('covered_with_activity');
      expect(day0.knownCostCents).toBe(120);
      expect(day0.dedupedMirrorCount).toBe(1);
      expect(day0.traceableMirrorKeys).toEqual(['m_day0_a', 'm_day0_b_dup']);

      // Day 1 covered_no_activity vs Day 2 missing_coverage despite 2 background health events!
      expect(report.dailyRows[1]!.coverageState).toBe('covered_no_activity');
      const day2 = report.dailyRows[2]!;
      expect(day2.coverageState).toBe('missing_coverage');
      expect(day2.backgroundHealthEventCount).toBe(2);
      expect(report.backgroundHealthExcludedFromCoverage).toBe(true);

      // Day 29 (2026-12-27) marked in-progress with asOfTimestamp
      const todayRow = report.dailyRows[29]!;
      expect(todayRow.date).toBe('2026-12-27');
      expect(todayRow.coverageState).toBe('current_day_in_progress');
      expect(todayRow.isCurrentDayInProgress).toBe(true);
      expect(todayRow.asOfTimestamp).toBe('2026-12-27T16:30:00.000Z');

      // Unknown-cost models NEVER appear in costRanking (and incomplete coverage suppresses extrapolated rankings)
      expect(report.unknownCostRankHidden).toBe(true);
      expect(report.unknownNeverRankedAsZeroOrCheap).toBe(true);
      expect(report.extrapolatedRankingForbidden).toBe(true);
      expect(report.costRanking).toHaveLength(0);
      expect(
        report.hiddenUnknownCostModels.some(
          (m) => m.modelName === 'byos-subscription-unknown',
        ),
      ).toBe(true);

      expect(() => BillingCycleReportSchema.parse(report.contractReport)).not.toThrow();
      expect(report.contractReport.earlyWindowDays).toBe(8);
      expect(report.contractReport.lateWindowDays).toBe(22);
      expect(report.contractReport.unknownCostRankHidden).toBe(true);
    });

    it('ranks ONLY fully-known models when 30-day coverage is complete and still hides unknown-cost models', () => {
      // Cover all 30 days completely
      const records = [];
      const start = new Date(Date.UTC(2026, 10, 28));
      for (let i = 0; i < 30; i += 1) {
        const dt = new Date(start.getTime() + i * 86_400_000);
        const iso = dt.toISOString().slice(0, 10);
        records.push({
          logicalEventId: `ev_cov_${i}`,
          mirrorKey: `mk_cov_${i}`,
          sourceId: 'src_full',
          date: iso,
          eventKind: 'user_coverage_confirmed_idle' as const,
        });
      }
      // Add one known-cost model and one unknown-cost model on day 5
      records.push(
        {
          logicalEventId: 'ev_known_model',
          mirrorKey: 'mk_known_model',
          sourceId: 'src_byok',
          date: '2026-12-03',
          eventKind: 'user_activity' as const,
          userInputSignals: 1,
          workItemCount: 1,
          subtaskCount: 1,
          dispatchCount: 1,
          modelName: 'claude-sonnet-known',
          tokenCount: 10000,
          costKnown: true,
          costCents: 450,
          estimatedGapCents: 0,
        },
        {
          logicalEventId: 'ev_unknown_model',
          mirrorKey: 'mk_unknown_model',
          sourceId: 'src_byos',
          date: '2026-12-03',
          eventKind: 'user_activity' as const,
          userInputSignals: 1,
          workItemCount: 1,
          subtaskCount: 1,
          dispatchCount: 1,
          modelName: 'mystery-unknown-model',
          tokenCount: 20000,
          costKnown: false,
          costCents: null,
          estimatedGapCents: 0,
        },
      );

      const report = buildMonthlyUsageCoverageReport({
        tenantId: TENANT,
        projectId: PROJECT,
        actorId: ACTOR,
        cycleLabel: '2026-12-full',
        cycleStartDate: '2026-11-28',
        currentDate: null,
        asOfTimestamp: '2026-12-28T00:00:00.000Z',
        syntheticOnly: true,
        records,
      });

      expect(report.coverageComplete).toBe(true);
      expect(report.missingCoverageDayCount).toBe(0);
      // Known model ranked, unknown model STRICTLY hidden (never ranked as 0/cheapest!)
      expect(report.costRanking.map((r) => r.modelName)).toEqual([
        'claude-sonnet-known',
      ]);
      expect(report.hiddenUnknownCostModels.map((m) => m.modelName)).toEqual([
        'mystery-unknown-model',
      ]);
    });
  });
});
