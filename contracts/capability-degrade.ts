import type { ExtendedLifecycleOptRecord } from './extended-w3';

/**
 * Pure DTO / contract types for US-161 (Grok Accounting & Capability Separation),
 * US-162 (Multi-Tool Capability Inventory), and US-157 (Near-Quota Shared-Bucket
 * Graceful Downgrade to Manual Mode).
 *
 * Kept strictly type-only in the shared contracts layer so UI components (e.g.
 * `features/usage/BillingReconcilePanel.tsx`) never statically or transitively
 * reference `@/delegation/**` (`R4-01-BYOS-DRIVER` isolation boundary).
 */

export type GrokEventRole =
  | 'grok_bot'
  | 'grok_cli'
  | 'grok_api'
  | 'grok_connection_event';

export type GrokMeteringAttribution =
  | 'grok_bot_channel'
  | 'grok_cli_channel'
  | 'grok_api_direct'
  | 'service_status_only';

export interface ClassifiedGrokEvent {
  eventId: string;
  role: GrokEventRole;
  displayName: string;
  originApp: string;
  receivingTool: string;
  knownModel: string;
  invocationType:
    | 'bot_chat'
    | 'cli_invocation'
    | 'model_api_call'
    | 'connection_status';
  meteringAttribution: GrokMeteringAttribution;
  verifiableCorrelationId: string | null;
  costKnown: boolean;
  costCents: number | null;
  currency: string;
  mergedMirrorKeys: string[];
  observedAt: string;
}

export interface CorrelatedGrokGroup {
  verifiableCorrelationId: string;
  rolesPresent: GrokEventRole[];
  eventIds: string[];
  originApps: string[];
  receivingTools: string[];
  knownModels: string[];
  basis: 'verifiable_correlation_id';
}

export interface GrokSeparationResult {
  usId: 'US-161';
  runId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  syntheticOnly: true;
  isolatedFromChannels: readonly ['byok', 'byos_internal_self_use', 'n1x_vllm'];
  crossChannelInferenceForbidden: true;
  zeroCrossInferenceByNameOrTime: true;
  connectionEventsExcludedFromChatAndBilling: true;
  mirrorsNeverInflateCount: true;
  rawEventCount: number;
  dedupedEventCount: number;
  duplicateMirrorsCollapsed: number;
  botChatCount: number;
  cliInvocationCount: number;
  apiCallCount: number;
  billableEventCount: number;
  serviceStatusEventCount: number;
  knownGrokSpendCents: number;
  unknownGrokCostCount: number;
  botEvents: ClassifiedGrokEvent[];
  cliEvents: ClassifiedGrokEvent[];
  apiEvents: ClassifiedGrokEvent[];
  serviceStatusEvents: ClassifiedGrokEvent[];
  correlatedGroups: CorrelatedGrokGroup[];
  uncorrelatedEvents: ClassifiedGrokEvent[];
  l2Record: ExtendedLifecycleOptRecord;
  generatedAt: string;
}

export interface ToolVersionArtifact {
  toolId: 'claude_code' | 'cursor' | 'agy' | 'codex' | 'grok_cli' | 'other';
  artifactKind: 'review_comment' | 'code_change';
  targetVersion: string;
  artifactSha256: string;
  summary: string;
  observedAt: string;
}

export interface MultiToolInventoryEntry {
  toolId: string;
  toolName: string;
  vendor: string;
  evidenceStatus: 'verified' | 'pending_verification';
  evidenceDate: string | null;
  sourceRef: string | null;
  verifiableCapabilities: string[];
  knownGaps: string[];
  allowedNextSteps: string[];
  connectionActivated: false;
  manualBackfillAllowed: true;
}

export interface ToolVersionComparisonRow {
  targetVersion: string;
  claudeCodeReviews: ToolVersionArtifact[];
  cursorChanges: ToolVersionArtifact[];
  versionAligned: boolean;
  mismatchReason: string | null;
  countsAsUserUtterance: false;
}

export interface MultiToolInventoryResult {
  usId: 'US-162';
  inventoryId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  syntheticOnly: true;
  inventoryOnly: true;
  connectionsActivatedCount: 0;
  executionCapabilitiesAddedCount: 0;
  delegationsInitiated: 0;
  externalChangesAndReviewsCountAsUserSpeech: false;
  userUtteranceCountDelta: 0;
  verifiedCount: number;
  pendingVerificationCount: number;
  entries: MultiToolInventoryEntry[];
  versionComparisons: ToolVersionComparisonRow[];
  l2Record: ExtendedLifecycleOptRecord;
  generatedAt: string;
}

export interface InFlightActionExposure {
  actionId: string;
  workItemId: string;
  aliasId: string;
  reservedExposureCents: number;
  actualSettledCents: number | null;
  status: 'in_flight_locked' | 'settled_truthfully';
}

export interface AffectedWorkDecision {
  actionId: string;
  workItemId: string;
  title: string;
  essential: boolean;
  disposition:
    | 'held_manual_only'
    | 'blocked_quota_unknown'
    | 'eligible_normal_dispatch';
  dispatched: boolean;
  reason: string;
  manualPathRequiresOriginalPermission: true;
}

export interface QuotaDegradeEvaluationResult {
  usId: 'US-157';
  evaluationId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  payerEntity: string;
  billingCycle: string;
  quotaBucketId: string;
  currency: string;
  syntheticOnly: true;
  thresholdSource: string;
  quotaUpdatedAt: string;
  quotaKnown: boolean;
  allAliasesMergedIntoSharedBucket: true;
  mergedAliasIds: string[];
  bucketLimitCents: number | null;
  mergedConsumedCents: number;
  inFlightExposureLockedCents: number;
  knownRemainingCents: number | null;
  remainingRatioPct: number | null;
  mode: 'normal' | 'manual_degraded';
  degradeTriggerReason:
    | 'none'
    | 'quota_unknown_fail_closed'
    | 'near_quota_threshold_reached'
    | 'manually_tightened';
  quotaUnknownBlockedDependentActions: boolean;
  unsentActionsDispatched: number;
  unsentNonEssentialDispatched: number;
  inFlightExposureRemainsLocked: true;
  inFlightExposureReleasedPrematurely: false;
  manualViewAutoRetriesTriggered: 0;
  silentPathSwitchTriggered: false;
  manualPathRequiresOriginalPermission: true;
  inFlightLedger: InFlightActionExposure[];
  affectedWorkItems: AffectedWorkDecision[];
  l2Record: ExtendedLifecycleOptRecord;
  evaluatedAt: string;
}

export interface ManualDegradeViewResult {
  evaluationId: string;
  quotaBucketId: string;
  mode: 'normal' | 'manual_degraded';
  thresholdSource: string;
  knownRemainingCents: number | null;
  quotaUpdatedAt: string;
  inFlightExposureLockedCents: number;
  heldManualActionCount: number;
  autoRetriesTriggered: 0;
  silentPathSwitchTriggered: false;
  newCallsInitiated: 0;
  viewedByActorId: string;
  viewedAt: string;
}
