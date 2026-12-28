import { z } from 'zod';
import {
  ActorIdSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  TenantIdSchema,
} from '@contracts/identity';
import {
  DailyBriefItemSchema,
  DailyBriefSnapshotSchema,
} from '@contracts/daily-incidents';

export class DailyDomainError extends Error {
  readonly code: string;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 404 | 409 | 412 | 422 = 422,
  ) {
    super(message);
    this.name = 'DailyDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export const BusinessDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const SyntheticSourceStatusSchema = z.object({
  sourceId: z.string().min(2).max(64),
  sourceKind: z.enum([
    'work_items',
    'calendar_synthetic',
    'metering_unknown',
    'incident_watch',
    'yesterday_evening_brief',
  ]),
  label: z.string().min(1).max(120),
  syncState: z.enum(['synced', 'pending_sync', 'revoked']),
  syncedAt: IsoTimestampSchema.nullable(),
  authorized: z.boolean(),
});

export const SyntheticCalendarSlotSchema = z.object({
  slotId: z.string().min(2).max(64),
  title: z.string().min(1).max(160),
  startAt: IsoTimestampSchema,
  endAt: IsoTimestampSchema,
  sourceId: z.string().min(2).max(64).default('src_calendar_synthetic'),
});

export const SyntheticDailySourceItemSchema = z.object({
  originWorkItemKey: z.string().min(3).max(128),
  sourceId: z.string().min(2).max(64),
  category: DailyBriefItemSchema.shape.category,
  severity: DailyBriefItemSchema.shape.severity,
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(1000),
  deepLinkHref: z.string().startsWith('/'),
  observedAt: IsoTimestampSchema,
  ownerActorId: ActorIdSchema.nullable().default(null),
  isAdhocAlert: z.boolean().default(false),
  isUnreconciledCost: z.boolean().default(false),
  signalKey: z.string().min(2).max(128).nullable().default(null),
});

export const GenerateMorningBriefInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  timezone: z.string().min(3).max(64).default('Asia/Shanghai'),
  triggeredByActorId: ActorIdSchema,
  triggerSource: z.enum(['manual_user_action', 'background_cron', 'auto_schedule']).default('manual_user_action'),
  manualOnly: z.boolean().default(true),
  autoScheduleEnabled: z.boolean().default(false),
  autoDispatchEnabled: z.boolean().default(false),
  syntheticFixtureOnly: z.boolean().default(true),
  policyEpoch: EpochSchema.default(1),
  controlEpoch: EpochSchema.default(1),
  windowStart: IsoTimestampSchema,
  windowEnd: IsoTimestampSchema,
  sources: z.array(SyntheticSourceStatusSchema).min(1),
  sourceItems: z.array(SyntheticDailySourceItemSchema),
  calendarSlots: z.array(SyntheticCalendarSlotSchema).default([]),
  yesterdayEveningBriefId: z.string().min(6).max(128).nullable().default(null),
  previousMorningBrief: z
    .object({
      briefId: z.string(),
      briefVersion: z.number().int().positive(),
      itemKeys: z.array(z.string()),
      pendingSourceIds: z.array(z.string()),
    })
    .nullable()
    .default(null),
  existingWorkItemKeys: z.array(z.string()).default([]),
  generatedAt: IsoTimestampSchema.optional(),
});

export type SyntheticSourceStatus = z.infer<typeof SyntheticSourceStatusSchema>;
export type SyntheticCalendarSlot = z.infer<typeof SyntheticCalendarSlotSchema>;
export type SyntheticDailySourceItem = z.infer<typeof SyntheticDailySourceItemSchema>;
export type GenerateMorningBriefInput = z.input<typeof GenerateMorningBriefInputSchema>;

export interface CalendarOverlapConflict {
  conflictId: string;
  slotAId: string;
  slotATitle: string;
  slotBId: string;
  slotBTitle: string;
  overlapStartAt: string;
  overlapEndAt: string;
  resolvedByEvidence: false;
  note: string;
}

export interface MorningBriefRecord {
  snapshot: z.infer<typeof DailyBriefSnapshotSchema>;
  briefVersion: number;
  timezone: string;
  windowStart: string;
  windowEnd: string;
  readiness: 'ready' | 'partial_ready';
  pendingSourceGaps: Array<{
    sourceId: string;
    label: string;
    notice: string;
  }>;
  revokedSourcesRemoved: string[];
  excludedOutOfWindowCount: number;
  yesterdayReferenceOnlyId: string | null;
  yesterdaySubstitutedAsMorning: false;
  calendarConflicts: CalendarOverlapConflict[];
  sourceStatuses: SyntheticSourceStatus[];
  originWorkItemKeys: string[];
  duplicateWorkItemsCreated: 0;
  refreshDiff: {
    previousBriefVersion: number;
    newlyAddedItemKeys: string[];
    closedSourceGapIds: string[];
  } | null;
  syntheticFixtureOnly: true;
}

/* ==========================================================================
 * US-141: Daily Decisions, Calendar Conflicts & Idempotent Signal-to-Todo
 * ========================================================================== */

export const DailyDecisionActionSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  actorId: ActorIdSchema,
  expectedBriefVersion: z.number().int().positive(),
  currentBriefVersion: z.number().int().positive(),
  actionType: z.enum([
    'prioritize_now',
    'defer_to_tomorrow',
    'convert_signal_to_todo',
  ]),
  itemKey: z.string().min(2).max(128),
  sourceSignalKey: z.string().min(2).max(128).nullable().default(null),
  deferredUntilDate: BusinessDateSchema.nullable().default(null),
  reviewCheckpointAt: IsoTimestampSchema.nullable().default(null),
  existingTodoSignalKeys: z.array(z.string()).default([]),
  syntheticFixtureOnly: z.boolean().default(true),
  decidedAt: IsoTimestampSchema.optional(),
});

export type DailyDecisionActionInput = z.input<typeof DailyDecisionActionSchema>;

export interface DailyDecisionRecord {
  decisionId: string;
  businessDate: string;
  itemKey: string;
  actionType: 'prioritize_now' | 'defer_to_tomorrow' | 'convert_signal_to_todo';
  actorId: string;
  deferredUntilDate: string | null;
  reviewCheckpointAt: string | null;
  createdTodoId: string | null;
  deduplicatedExistingTodo: boolean;
  duplicateWorkItemsCreated: 0;
  externalCalendarMutated: false;
  invitationsSent: 0;
  autoApprovedCount: 0;
  decidedAt: string;
}

/* ==========================================================================
 * US-142: Evening Brief, Morning-vs-Evening Diff & Cross-Day Carryover
 * ========================================================================== */

export const EveningItemOutcomeSchema = z.object({
  originWorkItemKey: z.string().min(3).max(128),
  title: z.string().min(1).max(200),
  category: DailyBriefItemSchema.shape.category,
  severity: DailyBriefItemSchema.shape.severity,
  deepLinkHref: z.string().startsWith('/'),
  outcome: z.enum([
    'signed_off',
    'deferred',
    'awaiting_evidence',
    'unresolved_alert',
    'unreconciled_cost',
  ]),
  deferredUntilDate: BusinessDateSchema.nullable().default(null),
  ownerActorId: ActorIdSchema.nullable().default(null),
  evidenceNote: z.string().min(1).max(500),
  decidedAt: IsoTimestampSchema,
  isAdhocEveningItem: z.boolean().default(false),
});

export const GenerateEveningBriefInputSchema = z.object({
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  businessDate: BusinessDateSchema,
  timezone: z.string().min(3).max(64).default('Asia/Shanghai'),
  triggeredByActorId: ActorIdSchema,
  triggerSource: z.enum(['manual_user_action', 'background_cron', 'auto_schedule']).default('manual_user_action'),
  manualOnly: z.boolean().default(true),
  autoScheduleEnabled: z.boolean().default(false),
  autoDispatchEnabled: z.boolean().default(false),
  syntheticFixtureOnly: z.boolean().default(true),
  policyEpoch: EpochSchema.default(1),
  controlEpoch: EpochSchema.default(1),
  windowStart: IsoTimestampSchema,
  windowEnd: IsoTimestampSchema,
  latestEveningDecisionAt: IsoTimestampSchema.nullable().default(null),
  reportObservedAt: IsoTimestampSchema,
  itemOutcomes: z.array(EveningItemOutcomeSchema),
  generatedAt: IsoTimestampSchema.optional(),
});

export type EveningItemOutcome = z.infer<typeof EveningItemOutcomeSchema>;
export type GenerateEveningBriefInput = z.input<typeof GenerateEveningBriefInputSchema>;

export interface EveningBriefRecord {
  snapshot: z.infer<typeof DailyBriefSnapshotSchema>;
  briefVersion: number;
  timezone: string;
  windowStart: string;
  windowEnd: string;
  reportObservedAt: string;
  originalMorningOutcomes: EveningItemOutcome[];
  adhocEveningItems: EveningItemOutcome[];
  unresolvedAlertKeys: string[];
  unreconciledCostKeys: string[];
  staleLateReportRejected: false;
  syntheticFixtureOnly: true;
}

export interface CarryoverItem {
  originWorkItemKey: string;
  title: string;
  category: z.infer<typeof DailyBriefItemSchema>['category'];
  severity: z.infer<typeof DailyBriefItemSchema>['severity'];
  deepLinkHref: string;
  carryReason:
    | 'deferred'
    | 'awaiting_evidence'
    | 'unresolved_alert'
    | 'unreconciled_cost';
  deferredUntilDate: string | null;
  ownerActorId: string | null;
  priorEveningEvidenceRef: string;
  fromBusinessDate: string;
  targetBusinessDate: string;
}

export interface MorningEveningDiffResult {
  tenantId: string;
  projectId: string;
  businessDate: string;
  nextBusinessDate: string;
  manualReconciliationMode: boolean;
  morningItemKeys: string[];
  signedOffKeys: string[];
  deferredItems: CarryoverItem[];
  awaitingEvidenceItems: CarryoverItem[];
  adhocAlerts: CarryoverItem[];
  unreconciledCosts: CarryoverItem[];
  nextDayCarryover: CarryoverItem[];
  unresolvedPersistedAcrossDayBoundary: true;
  duplicateWorkItemsCreated: 0;
  computedAt: string;
}
