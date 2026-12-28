import { describe, expect, it } from 'vitest';
import {
  computeMorningEveningDiffAndCarryover,
  DailyDomainError,
  generateSyntheticEveningBrief,
  generateSyntheticMorningBrief,
  mergeCarryoverIntoNextDaySources,
  processDailyDecisionAction,
} from '@/domain/daily';

describe('W2-S6 Synthetic Daily Briefs & Cross-Day Carryover (US-140, 141, 142)', () => {
  const windowStart = '2026-12-28T00:00:00.000Z';
  const windowEnd = '2026-12-28T15:59:59.000Z';

  describe('US-140: Manual-only synthetic morning brief & source freshness/revocation', () => {
    it('rejects any background cron or auto-dispatch trigger (manualOnly=true enforced)', () => {
      expect(() =>
        generateSyntheticMorningBrief({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          businessDate: '2026-12-28',
          triggeredByActorId: 'single_sme_owner',
          triggerSource: 'background_cron',
          autoScheduleEnabled: true,
          windowStart,
          windowEnd,
          sources: [
            {
              sourceId: 'src_work_items',
              sourceKind: 'work_items',
              label: '工作项',
              syncState: 'synced',
              syncedAt: '2026-12-28T00:10:00.000Z',
              authorized: true,
            },
          ],
          sourceItems: [],
        }),
      ).toThrowError(DailyDomainError);
    });

    it('shows partial_ready when calendar is unsynced, strips revoked sources, excludes out-of-window & yesterday evening items, then computes refreshDiff after sync', () => {
      const firstRun = generateSyntheticMorningBrief({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        businessDate: '2026-12-28',
        triggeredByActorId: 'single_sme_owner',
        windowStart,
        windowEnd,
        yesterdayEveningBriefId: 'brf_yesterday_evening_01',
        sources: [
          {
            sourceId: 'src_work_items',
            sourceKind: 'work_items',
            label: '今日工作项',
            syncState: 'synced',
            syncedAt: '2026-12-28T00:15:00.000Z',
            authorized: true,
          },
          {
            sourceId: 'src_calendar_synthetic',
            sourceKind: 'calendar_synthetic',
            label: '合成日程',
            syncState: 'pending_sync',
            syncedAt: null,
            authorized: true,
          },
          {
            sourceId: 'src_revoked_feed',
            sourceKind: 'incident_watch',
            label: '已撤权来源',
            syncState: 'revoked',
            syncedAt: null,
            authorized: false,
          },
          {
            sourceId: 'src_yesterday_evening',
            sourceKind: 'yesterday_evening_brief',
            label: '昨日夜报',
            syncState: 'synced',
            syncedAt: '2026-12-27T14:00:00.000Z',
            authorized: true,
          },
        ],
        sourceItems: [
          {
            originWorkItemKey: 'wi_item_1',
            sourceId: 'src_work_items',
            category: 'pending_approval',
            severity: 'warn',
            title: '商机证据核验',
            summary: '待今日拍板',
            deepLinkHref: '/opportunities/opp_alpha_001',
            observedAt: '2026-12-28T00:10:00.000Z',
          },
          {
            originWorkItemKey: 'wi_out_of_window',
            sourceId: 'src_work_items',
            category: 'evidence_gap',
            severity: 'info',
            title: '超窗历史记录',
            summary: '不应进入今日时间窗',
            deepLinkHref: '/today',
            observedAt: '2026-12-26T10:00:00.000Z',
          },
          {
            originWorkItemKey: 'wi_revoked_secret',
            sourceId: 'src_revoked_feed',
            category: 'incident_watch',
            severity: 'critical',
            title: '撤权来源内容',
            summary: '失权后必须立即移除',
            deepLinkHref: '/inbox',
            observedAt: '2026-12-28T00:12:00.000Z',
          },
          {
            originWorkItemKey: 'wi_yesterday_masquerade',
            sourceId: 'src_yesterday_evening',
            category: 'pending_approval',
            severity: 'info',
            title: '昨日夜报旧项',
            summary: '不得顶替今日晨报',
            deepLinkHref: '/today',
            observedAt: '2026-12-28T00:01:00.000Z',
          },
        ],
      });

      expect(firstRun.snapshot.manualOnly).toBe(true);
      expect(firstRun.snapshot.autoScheduleEnabled).toBe(false);
      expect(firstRun.snapshot.autoDispatchEnabled).toBe(false);
      expect(firstRun.readiness).toBe('partial_ready');
      expect(firstRun.pendingSourceGaps).toHaveLength(1);
      expect(firstRun.revokedSourcesRemoved).toEqual(['src_revoked_feed']);
      expect(firstRun.excludedOutOfWindowCount).toBe(1);
      expect(firstRun.yesterdaySubstitutedAsMorning).toBe(false);
      expect(firstRun.snapshot.items.map((i) => i.itemKey)).toEqual(['wi_item_1']);

      // Sync calendar & re-run same day morning brief -> updates version & computes refreshDiff
      const refreshed = generateSyntheticMorningBrief({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        businessDate: '2026-12-28',
        triggeredByActorId: 'single_sme_owner',
        windowStart,
        windowEnd,
        previousMorningBrief: {
          briefId: firstRun.snapshot.briefId,
          briefVersion: firstRun.briefVersion,
          itemKeys: firstRun.originWorkItemKeys,
          pendingSourceIds: firstRun.pendingSourceGaps.map((g) => g.sourceId),
        },
        sources: [
          {
            sourceId: 'src_work_items',
            sourceKind: 'work_items',
            label: '今日工作项',
            syncState: 'synced',
            syncedAt: '2026-12-28T00:15:00.000Z',
            authorized: true,
          },
          {
            sourceId: 'src_calendar_synthetic',
            sourceKind: 'calendar_synthetic',
            label: '合成日程',
            syncState: 'synced',
            syncedAt: '2026-12-28T00:45:00.000Z',
            authorized: true,
          },
        ],
        sourceItems: [
          {
            originWorkItemKey: 'wi_item_1',
            sourceId: 'src_work_items',
            category: 'pending_approval',
            severity: 'warn',
            title: '商机证据核验',
            summary: '待今日拍板',
            deepLinkHref: '/opportunities/opp_alpha_001',
            observedAt: '2026-12-28T00:10:00.000Z',
          },
          {
            originWorkItemKey: 'wi_cal_signal_2',
            sourceId: 'src_calendar_synthetic',
            category: 'pending_approval',
            severity: 'info',
            title: '同步后的客户评审议程',
            summary: '来自已同步合成日历',
            deepLinkHref: '/today',
            observedAt: '2026-12-28T00:40:00.000Z',
          },
        ],
        calendarSlots: [
          {
            slotId: 'slot_a',
            title: '客户方案评审',
            startAt: '2026-12-28T02:00:00.000Z',
            endAt: '2026-12-28T03:00:00.000Z',
          },
          {
            slotId: 'slot_b',
            title: '商机复盘会',
            startAt: '2026-12-28T02:30:00.000Z',
            endAt: '2026-12-28T03:30:00.000Z',
          },
        ],
      });

      expect(refreshed.readiness).toBe('ready');
      expect(refreshed.briefVersion).toBe(2);
      expect(refreshed.snapshot.briefId).toBe(firstRun.snapshot.briefId);
      expect(refreshed.refreshDiff).toEqual({
        previousBriefVersion: 1,
        newlyAddedItemKeys: ['wi_cal_signal_2'],
        closedSourceGapIds: ['src_calendar_synthetic'],
      });
      expect(refreshed.calendarConflicts).toHaveLength(1);
      expect(refreshed.calendarConflicts[0]?.resolvedByEvidence).toBe(false);
    });
  });

  describe('US-141: Daily decisions, version check & idempotent signal-to-todo', () => {
    it('enforces version check (412), deduplicates repeated signal-to-todo clicks (0 duplicates), and performs 0 external calendar mutations', () => {
      expect(() =>
        processDailyDecisionAction({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          businessDate: '2026-12-28',
          actorId: 'single_sme_owner',
          expectedBriefVersion: 1,
          currentBriefVersion: 2,
          actionType: 'prioritize_now',
          itemKey: 'wi_item_1',
        }),
      ).toThrowError(DailyDomainError);

      const firstConvert = processDailyDecisionAction({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        businessDate: '2026-12-28',
        actorId: 'single_sme_owner',
        expectedBriefVersion: 2,
        currentBriefVersion: 2,
        actionType: 'convert_signal_to_todo',
        itemKey: 'sig_supplier_01',
        sourceSignalKey: 'sig_supplier_01',
        existingTodoSignalKeys: [],
      });

      const secondConvert = processDailyDecisionAction({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        businessDate: '2026-12-28',
        actorId: 'single_sme_owner',
        expectedBriefVersion: 2,
        currentBriefVersion: 2,
        actionType: 'convert_signal_to_todo',
        itemKey: 'sig_supplier_01',
        sourceSignalKey: 'sig_supplier_01',
        existingTodoSignalKeys: ['sig_supplier_01'],
      });

      expect(firstConvert.createdTodoId).toBe(secondConvert.createdTodoId);
      expect(secondConvert.deduplicatedExistingTodo).toBe(true);
      expect(secondConvert.duplicateWorkItemsCreated).toBe(0);
      expect(secondConvert.externalCalendarMutated).toBe(false);
      expect(secondConvert.invitationsSent).toBe(0);
      expect(secondConvert.autoApprovedCount).toBe(0);
    });
  });

  describe('US-142: Evening brief, late stale report guard & cross-day carryover with 0 duplicate work items', () => {
    it('blocks late stale report from overwriting newer evening decisions', () => {
      expect(() =>
        generateSyntheticEveningBrief({
          tenantId: 'tenant_synth_001',
          projectId: 'proj_synth_pilot_a',
          businessDate: '2026-12-28',
          triggeredByActorId: 'single_sme_owner',
          windowStart,
          windowEnd,
          latestEveningDecisionAt: '2026-12-28T13:00:00.000Z',
          reportObservedAt: '2026-12-28T12:00:00.000Z',
          itemOutcomes: [],
        }),
      ).toThrowError(DailyDomainError);
    });

    it('separates original 3 morning items + 1 ad-hoc alert and carries over ONLY unresolved items to next morning with ZERO duplicate work items', () => {
      const morning = generateSyntheticMorningBrief({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        businessDate: '2026-12-28',
        triggeredByActorId: 'single_sme_owner',
        windowStart,
        windowEnd,
        sources: [
          {
            sourceId: 'src_work_items',
            sourceKind: 'work_items',
            label: '工作项',
            syncState: 'synced',
            syncedAt: '2026-12-28T00:10:00.000Z',
            authorized: true,
          },
        ],
        sourceItems: [
          {
            originWorkItemKey: 'wi_m1_signed',
            sourceId: 'src_work_items',
            category: 'pending_approval',
            severity: 'info',
            title: '晨报项 1（晚间签收）',
            summary: '待签收',
            deepLinkHref: '/deliverables',
            observedAt: '2026-12-28T00:05:00.000Z',
          },
          {
            originWorkItemKey: 'wi_m2_deferred',
            sourceId: 'src_work_items',
            category: 'pending_approval',
            severity: 'warn',
            title: '晨报项 2（晚间延期）',
            summary: '待确认排期',
            deepLinkHref: '/opportunities/opp_alpha_001',
            observedAt: '2026-12-28T00:06:00.000Z',
          },
          {
            originWorkItemKey: 'wi_m3_evidence',
            sourceId: 'src_work_items',
            category: 'evidence_gap',
            severity: 'warn',
            title: '晨报项 3（晚间等证据）',
            summary: '缺客户回执',
            deepLinkHref: '/opportunities/opp_alpha_001',
            observedAt: '2026-12-28T00:07:00.000Z',
          },
        ],
      });

      const evening = generateSyntheticEveningBrief({
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        businessDate: '2026-12-28',
        triggeredByActorId: 'single_sme_owner',
        windowStart,
        windowEnd,
        reportObservedAt: '2026-12-28T13:30:00.000Z',
        itemOutcomes: [
          {
            originWorkItemKey: 'wi_m1_signed',
            title: '晨报项 1（晚间签收）',
            category: 'pending_approval',
            severity: 'info',
            deepLinkHref: '/deliverables',
            outcome: 'signed_off',
            deferredUntilDate: null,
            ownerActorId: 'approver_a',
            evidenceNote: '已完成签收归档',
            decidedAt: '2026-12-28T13:00:00.000Z',
            isAdhocEveningItem: false,
          },
          {
            originWorkItemKey: 'wi_m2_deferred',
            title: '晨报项 2（晚间延期）',
            category: 'pending_approval',
            severity: 'warn',
            deepLinkHref: '/opportunities/opp_alpha_001',
            outcome: 'deferred',
            deferredUntilDate: '2026-12-29',
            ownerActorId: 'single_sme_owner',
            evidenceNote: '延期至次日复审',
            decidedAt: '2026-12-28T13:05:00.000Z',
            isAdhocEveningItem: false,
          },
          {
            originWorkItemKey: 'wi_m3_evidence',
            title: '晨报项 3（晚间等证据）',
            category: 'evidence_gap',
            severity: 'warn',
            deepLinkHref: '/opportunities/opp_alpha_001',
            outcome: 'awaiting_evidence',
            deferredUntilDate: null,
            ownerActorId: 'reviewer_b',
            evidenceNote: '等待复核人补齐盖章附件',
            decidedAt: '2026-12-28T13:10:00.000Z',
            isAdhocEveningItem: false,
          },
          {
            originWorkItemKey: 'inc_adhoc_alert_01',
            title: '晚间临时告警',
            category: 'incident_watch',
            severity: 'critical',
            deepLinkHref: '/inbox',
            outcome: 'unresolved_alert',
            deferredUntilDate: null,
            ownerActorId: 'single_sme_owner',
            evidenceNote: '保留独立处理状态，不得因跨日消失',
            decidedAt: '2026-12-28T13:15:00.000Z',
            isAdhocEveningItem: true,
          },
          {
            originWorkItemKey: 'cost_unreconciled_01',
            title: '未核对账费用项',
            category: 'metering_unknown',
            severity: 'warn',
            deepLinkHref: '/usage',
            outcome: 'unreconciled_cost',
            deferredUntilDate: null,
            ownerActorId: 'single_sme_owner',
            evidenceNote: '官方账单待核对，不得因结束当天消失',
            decidedAt: '2026-12-28T13:20:00.000Z',
            isAdhocEveningItem: true,
          },
        ],
      });

      expect(evening.originalMorningOutcomes).toHaveLength(3);
      expect(evening.adhocEveningItems).toHaveLength(2);

      const diff = computeMorningEveningDiffAndCarryover({
        morningBrief: morning,
        eveningBrief: evening,
      });

      expect(diff.signedOffKeys).toEqual(['wi_m1_signed']);
      expect(diff.deferredItems).toHaveLength(1);
      expect(diff.deferredItems[0]?.deferredUntilDate).toBe('2026-12-29');
      expect(diff.awaitingEvidenceItems[0]?.ownerActorId).toBe('reviewer_b');
      expect(diff.adhocAlerts).toHaveLength(1);
      expect(diff.unreconciledCosts).toHaveLength(1);
      // Signed-off item excluded; 4 unresolved items carried over
      expect(diff.nextDayCarryover.map((c) => c.originWorkItemKey)).toEqual([
        'wi_m2_deferred',
        'wi_m3_evidence',
        'inc_adhoc_alert_01',
        'cost_unreconciled_01',
      ]);
      expect(diff.duplicateWorkItemsCreated).toBe(0);

      // Cross-day merge into next day's morning brief even when wi_m2_deferred also appears in nextDayNewItems => 0 duplicates!
      const nextDayMerged = mergeCarryoverIntoNextDaySources({
        carryover: diff.nextDayCarryover,
        nextDayNewItems: [
          {
            originWorkItemKey: 'wi_m2_deferred',
            sourceId: 'src_work_items',
            category: 'pending_approval',
            severity: 'warn',
            title: '晨报项 2（次日队列已有）',
            summary: '同源工作项',
            deepLinkHref: '/opportunities/opp_alpha_001',
            observedAt: '2026-12-29T00:05:00.000Z',
          },
        ],
        nextDayWindowStart: '2026-12-29T00:00:00.000Z',
      });

      expect(nextDayMerged.duplicateWorkItemsCreated).toBe(0);
      expect(nextDayMerged.skippedDuplicateKeys).toEqual(['wi_m2_deferred']);
      expect(nextDayMerged.mergedSourceItems).toHaveLength(4);
      expect(
        new Set(nextDayMerged.mergedSourceItems.map((i) => i.originWorkItemKey)).size,
      ).toBe(4);
    });
  });
});
