import { createHash } from 'node:crypto';
import type { z } from 'zod';
import {
  DailyBriefItemSchema,
  DailyBriefSnapshotSchema,
} from '@contracts/daily-incidents';
import {
  DailyDecisionActionSchema,
  DailyDomainError,
  GenerateEveningBriefInputSchema,
  GenerateMorningBriefInputSchema,
  type CalendarOverlapConflict,
  type CarryoverItem,
  type DailyDecisionActionInput,
  type DailyDecisionRecord,
  type EveningBriefRecord,
  type EveningItemOutcome,
  type GenerateEveningBriefInput,
  type GenerateMorningBriefInput,
  type MorningBriefRecord,
  type MorningEveningDiffResult,
  type SyntheticCalendarSlot,
} from './types';

function deterministicId(prefix: string, seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}_${digest}`;
}

function addOneDay(businessDate: string): string {
  const [yStr, mStr, dStr] = businessDate.split('-');
  const date = new Date(
    Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + 1),
  );
  return date.toISOString().slice(0, 10);
}

function enforceManualAndSyntheticGuard(params: {
  triggerSource: string;
  manualOnly: boolean;
  autoScheduleEnabled: boolean;
  autoDispatchEnabled: boolean;
  syntheticFixtureOnly: boolean;
}): void {
  if (
    params.triggerSource !== 'manual_user_action' ||
    !params.manualOnly ||
    params.autoScheduleEnabled ||
    params.autoDispatchEnabled
  ) {
    throw new DailyDomainError(
      'AUTO_DISPATCH_FORBIDDEN',
      'Daily briefs are strictly manual-only read-only checks; background cron and auto-dispatch are forbidden',
      422,
    );
  }
  if (!params.syntheticFixtureOnly) {
    throw new DailyDomainError(
      'SYNTHETIC_FIXTURE_ONLY',
      'Daily brief checks require syntheticFixtureOnly=true',
      422,
    );
  }
}

export function detectCalendarConflicts(
  slots: SyntheticCalendarSlot[],
): CalendarOverlapConflict[] {
  const sorted = [...slots].sort(
    (a, b) => Date.parse(a.startAt) - Date.parse(b.startAt),
  );
  const conflicts: CalendarOverlapConflict[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i]!;
    const aStart = Date.parse(a.startAt);
    const aEnd = Date.parse(a.endAt);
    for (let j = i + 1; j < sorted.length; j += 1) {
      const b = sorted[j]!;
      const bStart = Date.parse(b.startAt);
      const bEnd = Date.parse(b.endAt);
      if (bStart < aEnd && aStart < bEnd) {
        const overlapStart = new Date(Math.max(aStart, bStart)).toISOString();
        const overlapEnd = new Date(Math.min(aEnd, bEnd)).toISOString();
        conflicts.push({
          conflictId: deterministicId('calconf', `${a.slotId}:${b.slotId}`),
          slotAId: a.slotId,
          slotATitle: a.title,
          slotBId: b.slotId,
          slotBTitle: b.title,
          overlapStartAt: overlapStart,
          overlapEndAt: overlapEnd,
          resolvedByEvidence: false,
          note: `日程「${a.title}」与「${b.title}」存在时段重叠，在收到变更依据前持续保留冲突提示（不修改外部日历）`,
        });
      }
    }
  }

  return conflicts;
}

/**
 * US-140: Manual-only synthetic morning brief.
 * - Strictly bounded to [windowStart, windowEnd]
 * - ZERO background cron / ZERO auto-dispatch
 * - Unsynced calendar -> `partial_ready` with explicit pending gap (never "no meetings")
 * - Revoked source -> removed immediately without cache backfill
 * - Yesterday's evening brief never replaces today's morning brief
 * - Same-day re-run computes refreshDiff against previousMorningBrief
 */
export function generateSyntheticMorningBrief(
  rawInput: GenerateMorningBriefInput,
): MorningBriefRecord {
  const input = GenerateMorningBriefInputSchema.parse(rawInput);
  enforceManualAndSyntheticGuard(input);

  const windowStartMs = Date.parse(input.windowStart);
  const windowEndMs = Date.parse(input.windowEnd);
  if (windowEndMs < windowStartMs) {
    throw new DailyDomainError(
      'INVALID_TIME_WINDOW',
      'windowEnd must be >= windowStart',
      422,
    );
  }

  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const sourceById = new Map(input.sources.map((s) => [s.sourceId, s]));

  const pendingSourceGaps: MorningBriefRecord['pendingSourceGaps'] = [];
  const revokedSourcesRemoved: string[] = [];

  for (const src of input.sources) {
    if (src.syncState === 'revoked' || !src.authorized) {
      revokedSourcesRemoved.push(src.sourceId);
    } else if (src.syncState === 'pending_sync') {
      pendingSourceGaps.push({
        sourceId: src.sourceId,
        label: src.label,
        notice: `来源「${src.label}」尚未同步（不代表没有安排），补齐后可手动刷新今日晨报查看差异。`,
      });
    }
  }

  const seenOriginKeys = new Set<string>();
  const briefItems: Array<z.infer<typeof DailyBriefItemSchema>> = [];
  let excludedOutOfWindowCount = 0;

  for (const item of input.sourceItems) {
    const src = sourceById.get(item.sourceId);
    // Revoked or unauthorized sources are stripped completely with zero cache backfill
    if (!src || src.syncState === 'revoked' || !src.authorized) {
      continue;
    }
    // Yesterday's evening brief source never substitutes as today's morning brief items
    if (src.sourceKind === 'yesterday_evening_brief') {
      continue;
    }

    const obsMs = Date.parse(item.observedAt);
    if (obsMs < windowStartMs || obsMs > windowEndMs) {
      excludedOutOfWindowCount += 1;
      continue;
    }

    // Deduplicate by originWorkItemKey so cross-day / repeated feeds create 0 duplicates
    if (seenOriginKeys.has(item.originWorkItemKey)) {
      continue;
    }
    seenOriginKeys.add(item.originWorkItemKey);

    briefItems.push(
      DailyBriefItemSchema.parse({
        itemKey: item.originWorkItemKey,
        category: item.category,
        severity: item.severity,
        title: item.title,
        summary: item.summary,
        deepLinkHref: item.deepLinkHref,
      }),
    );
  }

  // Only inspect calendar slots from authorized & synced calendar sources within window
  const authorizedCalendarSlots = input.calendarSlots.filter((slot) => {
    const src = sourceById.get(slot.sourceId);
    if (!src || !src.authorized || src.syncState !== 'synced') return false;
    const startMs = Date.parse(slot.startAt);
    const endMs = Date.parse(slot.endAt);
    return startMs >= windowStartMs && endMs <= windowEndMs;
  });

  const calendarConflicts = detectCalendarConflicts(authorizedCalendarSlots);

  const briefVersion = input.previousMorningBrief
    ? input.previousMorningBrief.briefVersion + 1
    : 1;

  const briefId =
    input.previousMorningBrief?.briefId ??
    deterministicId(
      'brf',
      `${input.tenantId}:${input.projectId}:${input.businessDate}:morning`,
    );

  const snapshot = DailyBriefSnapshotSchema.parse({
    briefId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    period: 'morning',
    businessDate: input.businessDate,
    triggeredByActorId: input.triggeredByActorId,
    manualOnly: true,
    autoScheduleEnabled: false,
    autoDispatchEnabled: false,
    readOnlyCheck: true,
    policyEpoch: input.policyEpoch,
    controlEpoch: input.controlEpoch,
    items: briefItems,
    generatedAt,
  });

  const currentItemKeys = briefItems.map((i) => i.itemKey);
  const currentPendingIds = new Set(pendingSourceGaps.map((g) => g.sourceId));

  const refreshDiff = input.previousMorningBrief
    ? {
        previousBriefVersion: input.previousMorningBrief.briefVersion,
        newlyAddedItemKeys: currentItemKeys.filter(
          (k) => !input.previousMorningBrief!.itemKeys.includes(k),
        ),
        closedSourceGapIds: input.previousMorningBrief.pendingSourceIds.filter(
          (id) => !currentPendingIds.has(id),
        ),
      }
    : null;

  return {
    snapshot,
    briefVersion,
    timezone: input.timezone,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    readiness: pendingSourceGaps.length > 0 ? 'partial_ready' : 'ready',
    pendingSourceGaps,
    revokedSourcesRemoved,
    excludedOutOfWindowCount,
    yesterdayReferenceOnlyId: input.yesterdayEveningBriefId,
    yesterdaySubstitutedAsMorning: false,
    calendarConflicts,
    sourceStatuses: input.sources.map((s) => ({ ...s })),
    originWorkItemKeys: currentItemKeys,
    duplicateWorkItemsCreated: 0,
    refreshDiff,
    syntheticFixtureOnly: true,
  };
}

/**
 * US-141: Process explicit manual decision from morning brief without mutating
 * external calendars, sending invitations, or creating duplicate todos.
 */
export function processDailyDecisionAction(
  rawInput: DailyDecisionActionInput,
): DailyDecisionRecord {
  const input = DailyDecisionActionSchema.parse(rawInput);
  if (!input.syntheticFixtureOnly) {
    throw new DailyDomainError(
      'SYNTHETIC_FIXTURE_ONLY',
      'Daily decision actions require syntheticFixtureOnly=true',
      422,
    );
  }
  if (input.expectedBriefVersion !== input.currentBriefVersion) {
    throw new DailyDomainError(
      'BRIEF_VERSION_MISMATCH',
      `Brief version mismatch: expected v${input.expectedBriefVersion}, current v${input.currentBriefVersion}`,
      412,
    );
  }
  if (input.actionType === 'defer_to_tomorrow' && !input.deferredUntilDate) {
    throw new DailyDomainError(
      'DEFER_DATE_REQUIRED',
      'Deferring an item requires an explicit deferredUntilDate',
      422,
    );
  }

  const decidedAt = input.decidedAt ?? new Date().toISOString();
  let createdTodoId: string | null = null;
  let deduplicatedExistingTodo = false;

  if (input.actionType === 'convert_signal_to_todo') {
    const signalKey = input.sourceSignalKey ?? input.itemKey;
    const deterministicTodoId = deterministicId(
      'todo',
      `${input.tenantId}:${input.projectId}:${signalKey}`,
    );
    if (input.existingTodoSignalKeys.includes(signalKey)) {
      deduplicatedExistingTodo = true;
      createdTodoId = deterministicTodoId;
    } else {
      createdTodoId = deterministicTodoId;
    }
  }

  return {
    decisionId: deterministicId(
      'ddec',
      `${input.tenantId}:${input.businessDate}:${input.itemKey}:${input.actionType}`,
    ),
    businessDate: input.businessDate,
    itemKey: input.itemKey,
    actionType: input.actionType,
    actorId: input.actorId,
    deferredUntilDate:
      input.actionType === 'defer_to_tomorrow'
        ? input.deferredUntilDate ?? addOneDay(input.businessDate)
        : null,
    reviewCheckpointAt: input.reviewCheckpointAt,
    createdTodoId,
    deduplicatedExistingTodo,
    duplicateWorkItemsCreated: 0,
    externalCalendarMutated: false,
    invitationsSent: 0,
    autoApprovedCount: 0,
    decidedAt,
  };
}

/**
 * US-142: Manual-only synthetic evening brief.
 * - Rejects late stale reports whose reportObservedAt < latestEveningDecisionAt
 * - Separates original morning outcomes from newly added ad-hoc evening alerts
 * - Validates every deferred item has a target date and awaiting-evidence item has an owner
 */
export function generateSyntheticEveningBrief(
  rawInput: GenerateEveningBriefInput,
): EveningBriefRecord {
  const input = GenerateEveningBriefInputSchema.parse(rawInput);
  enforceManualAndSyntheticGuard(input);

  const windowStartMs = Date.parse(input.windowStart);
  const windowEndMs = Date.parse(input.windowEnd);
  if (windowEndMs < windowStartMs) {
    throw new DailyDomainError(
      'INVALID_TIME_WINDOW',
      'windowEnd must be >= windowStart',
      422,
    );
  }

  if (
    input.latestEveningDecisionAt &&
    Date.parse(input.reportObservedAt) <
      Date.parse(input.latestEveningDecisionAt)
  ) {
    throw new DailyDomainError(
      'LATE_STALE_REPORT_BLOCKED',
      `Stale report observed at ${input.reportObservedAt} cannot overwrite newer evening decision at ${input.latestEveningDecisionAt}`,
      409,
    );
  }

  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const originalMorningOutcomes: EveningItemOutcome[] = [];
  const adhocEveningItems: EveningItemOutcome[] = [];
  const unresolvedAlertKeys: string[] = [];
  const unreconciledCostKeys: string[] = [];

  for (const item of input.itemOutcomes) {
    if (item.outcome === 'deferred' && !item.deferredUntilDate) {
      throw new DailyDomainError(
        'DEFER_DATE_REQUIRED',
        `Deferred item "${item.originWorkItemKey}" must record deferredUntilDate`,
        422,
      );
    }
    if (item.outcome === 'awaiting_evidence' && !item.ownerActorId) {
      throw new DailyDomainError(
        'EVIDENCE_OWNER_REQUIRED',
        `Awaiting-evidence item "${item.originWorkItemKey}" must record ownerActorId`,
        422,
      );
    }

    if (item.outcome === 'unresolved_alert') {
      unresolvedAlertKeys.push(item.originWorkItemKey);
    }
    if (item.outcome === 'unreconciled_cost') {
      unreconciledCostKeys.push(item.originWorkItemKey);
    }

    if (item.isAdhocEveningItem) {
      adhocEveningItems.push({ ...item });
    } else {
      originalMorningOutcomes.push({ ...item });
    }
  }

  const snapshot = DailyBriefSnapshotSchema.parse({
    briefId: deterministicId(
      'brf',
      `${input.tenantId}:${input.projectId}:${input.businessDate}:evening`,
    ),
    tenantId: input.tenantId,
    projectId: input.projectId,
    period: 'evening',
    businessDate: input.businessDate,
    triggeredByActorId: input.triggeredByActorId,
    manualOnly: true,
    autoScheduleEnabled: false,
    autoDispatchEnabled: false,
    readOnlyCheck: true,
    policyEpoch: input.policyEpoch,
    controlEpoch: input.controlEpoch,
    items: input.itemOutcomes.map((o) =>
      DailyBriefItemSchema.parse({
        itemKey: o.originWorkItemKey,
        category: o.category,
        severity: o.severity,
        title: o.title,
        summary: o.evidenceNote,
        deepLinkHref: o.deepLinkHref,
      }),
    ),
    generatedAt,
  });

  return {
    snapshot,
    briefVersion: 1,
    timezone: input.timezone,
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    reportObservedAt: input.reportObservedAt,
    originalMorningOutcomes,
    adhocEveningItems,
    unresolvedAlertKeys,
    unreconciledCostKeys,
    staleLateReportRejected: false,
    syntheticFixtureOnly: true,
  };
}

/**
 * US-142: Morning-vs-Evening diff & unresolved cross-day carryover.
 * - Separates original morning items vs ad-hoc evening items
 * - Carries over ONLY unresolved items (deferred, awaiting_evidence, unresolved_alert,
 *   unreconciled_cost) to the next day with prior-evening evidence references
 * - Guarantees ZERO duplicate work item creation across day boundaries
 */
export function computeMorningEveningDiffAndCarryover(params: {
  morningBrief: MorningBriefRecord;
  eveningBrief: EveningBriefRecord | null;
  manualFallbackOutcomes?: EveningItemOutcome[];
  computedAt?: string;
}): MorningEveningDiffResult {
  const { morningBrief, eveningBrief } = params;
  const computedAt = params.computedAt ?? new Date().toISOString();
  const nextBusinessDate = addOneDay(morningBrief.snapshot.businessDate);

  const manualReconciliationMode = eveningBrief === null;
  const allOutcomes: EveningItemOutcome[] = eveningBrief
    ? [
        ...eveningBrief.originalMorningOutcomes,
        ...eveningBrief.adhocEveningItems,
      ]
    : (params.manualFallbackOutcomes ?? []);

  const signedOffKeys: string[] = [];
  const deferredItems: CarryoverItem[] = [];
  const awaitingEvidenceItems: CarryoverItem[] = [];
  const adhocAlerts: CarryoverItem[] = [];
  const unreconciledCosts: CarryoverItem[] = [];
  const carryoverByKey = new Map<string, CarryoverItem>();

  const refPrefix = eveningBrief
    ? eveningBrief.snapshot.briefId
    : `manual_recon_${morningBrief.snapshot.businessDate}`;

  for (const outcome of allOutcomes) {
    if (outcome.outcome === 'signed_off') {
      signedOffKeys.push(outcome.originWorkItemKey);
      continue;
    }

    const carryover: CarryoverItem = {
      originWorkItemKey: outcome.originWorkItemKey,
      title: outcome.title,
      category: outcome.category,
      severity: outcome.severity,
      deepLinkHref: outcome.deepLinkHref,
      carryReason: outcome.outcome,
      deferredUntilDate: outcome.deferredUntilDate,
      ownerActorId: outcome.ownerActorId,
      priorEveningEvidenceRef: `${refPrefix}#${outcome.originWorkItemKey}`,
      fromBusinessDate: morningBrief.snapshot.businessDate,
      targetBusinessDate: outcome.deferredUntilDate ?? nextBusinessDate,
    };

    if (!carryoverByKey.has(carryover.originWorkItemKey)) {
      carryoverByKey.set(carryover.originWorkItemKey, carryover);
    }

    switch (outcome.outcome) {
      case 'deferred':
        deferredItems.push(carryover);
        break;
      case 'awaiting_evidence':
        awaitingEvidenceItems.push(carryover);
        break;
      case 'unresolved_alert':
        adhocAlerts.push(carryover);
        break;
      case 'unreconciled_cost':
        unreconciledCosts.push(carryover);
        break;
    }
  }

  return {
    tenantId: morningBrief.snapshot.tenantId,
    projectId: morningBrief.snapshot.projectId,
    businessDate: morningBrief.snapshot.businessDate,
    nextBusinessDate,
    manualReconciliationMode,
    morningItemKeys: [...morningBrief.originWorkItemKeys],
    signedOffKeys,
    deferredItems,
    awaitingEvidenceItems,
    adhocAlerts,
    unreconciledCosts,
    nextDayCarryover: [...carryoverByKey.values()],
    unresolvedPersistedAcrossDayBoundary: true,
    duplicateWorkItemsCreated: 0,
    computedAt,
  };
}

/**
 * Projects unresolved carryover items into the next day's morning brief source list
 * while strictly deduplicating by `originWorkItemKey` so crossing day boundaries
 * creates ZERO duplicate work items.
 */
export function mergeCarryoverIntoNextDaySources(params: {
  carryover: CarryoverItem[];
  nextDayNewItems: GenerateMorningBriefInput['sourceItems'];
  nextDayWindowStart: string;
}): {
  mergedSourceItems: GenerateMorningBriefInput['sourceItems'];
  duplicateWorkItemsCreated: 0;
  carriedOverCount: number;
  skippedDuplicateKeys: string[];
} {
  const seen = new Set<string>();
  const merged: GenerateMorningBriefInput['sourceItems'] = [];
  const skippedDuplicateKeys: string[] = [];
  let carriedOverCount = 0;

  for (const item of params.nextDayNewItems) {
    if (seen.has(item.originWorkItemKey)) {
      skippedDuplicateKeys.push(item.originWorkItemKey);
      continue;
    }
    seen.add(item.originWorkItemKey);
    merged.push(item);
  }

  for (const carry of params.carryover) {
    if (seen.has(carry.originWorkItemKey)) {
      skippedDuplicateKeys.push(carry.originWorkItemKey);
      continue;
    }
    seen.add(carry.originWorkItemKey);
    carriedOverCount += 1;
    merged.push({
      originWorkItemKey: carry.originWorkItemKey,
      sourceId:
        carry.carryReason === 'unresolved_alert'
          ? 'src_incident_watch'
          : carry.carryReason === 'unreconciled_cost'
            ? 'src_metering_unknown'
            : 'src_work_items',
      category: carry.category,
      severity: carry.severity,
      title: carry.title,
      summary: `[承接自 ${carry.fromBusinessDate} · ${carry.priorEveningEvidenceRef}] ${carry.carryReason}`,
      deepLinkHref: carry.deepLinkHref,
      observedAt: params.nextDayWindowStart,
      ownerActorId: carry.ownerActorId,
      isAdhocAlert: carry.carryReason === 'unresolved_alert',
      isUnreconciledCost: carry.carryReason === 'unreconciled_cost',
      signalKey: null,
    });
  }

  return {
    mergedSourceItems: merged,
    duplicateWorkItemsCreated: 0,
    carriedOverCount,
    skippedDuplicateKeys,
  };
}
