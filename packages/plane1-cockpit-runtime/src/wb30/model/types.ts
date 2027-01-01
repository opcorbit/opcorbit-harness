/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B3 Model Configuration, Atomic Budget Reservation & Unique Usage Ledger Types.
 * Strictly extends frozen `../core/contracts.ts` DTOs without mutating core contracts.
 */

import type {
  GetBotModelResult,
  GetBotUsageQuery,
  GetBotUsageResult,
  PatchBotModelCmd,
  PatchBotModelResult,
  Wb30ActorContext,
  Wb30Cmd,
  Wb30ExecutionChannel,
  Wb30Receipt,
  Wb30Result,
  Wb30Space,
  Wb30UsageLedgerEntry,
} from '../core/contracts.ts';

export type ModelConnectionStatus =
  | 'available'
  | 'degraded'
  | 'offline'
  | 'unavailable';

export const MODEL_CONNECTION_STATUSES = Object.freeze([
  'available',
  'degraded',
  'offline',
  'unavailable',
] as const satisfies readonly ModelConnectionStatus[]);

export const MODEL_EXECUTION_CHANNELS = Object.freeze([
  'offline-stub',
  'byok',
  'n1x_vllm',
  'byos_internal_self_use',
] as const satisfies readonly Wb30ExecutionChannel[]);

export type ModelUnavailablePolicyId = 'ask' | 'stop' | 'fail_closed';

export const ALLOWED_UNAVAILABLE_POLICIES = Object.freeze([
  'ask',
  'stop',
  'fail_closed',
] as const satisfies readonly ModelUnavailablePolicyId[]);

export type ModelConnectionDescriptor = Readonly<{
  tenantId: string;
  connectionId: string;
  label: string;
  status: ModelConnectionStatus;
  unavailableReason: string | null;
  executionChannel: Wb30ExecutionChannel;
  supportedModelIds: readonly string[];
  allowedBillingOwners: readonly string[];
  supportedCurrencies: readonly string[];
  /** Optional space restriction; when empty/null, available to all tenant spaces. */
  allowedSpaces: readonly Wb30Space[] | null;
  updatedAt: string;
}>;

/**
 * Extends frozen `GetBotModelResult` with authoritative `connectionStatus`.
 */
export type ModelConfigResult = GetBotModelResult &
  Readonly<{
    connectionStatus: ModelConnectionStatus;
    connectionStatusReason: string | null;
    executionChannel: Wb30ExecutionChannel | null;
    updatedAt: string;
    availableConnections?: readonly ModelConnectionDescriptor[];
  }>;

export type UsageCostStatus = 'verified' | 'pending_verification';

/**
 * Extends frozen `Wb30UsageLedgerEntry` with explicit `modelVersion` (= `actualModelVersion`),
 * `tokens` (= `totalTokens`), pinned `modelRevisionSnapshot`, `billingOwner`, and cost status.
 * Strictly deduplicated per `(tenantId, requestId)` — never fabricated from dropdown config.
 */
export type BotUsageLedgerEntry = Wb30UsageLedgerEntry &
  Readonly<{
    modelVersion: string;
    tokens: number | null;
    cachedInputTokens?: number | null;
    modelRevisionSnapshot: string;
    billingOwner: string;
    conversationId: string | null;
    costStatus: UsageCostStatus;
    receiptRevision: number;
    lastReceiptId: string;
  }>;

/**
 * Extends frozen `GetBotUsageResult` with enriched `BotUsageLedgerEntry` items.
 */
export type BotUsageResult = Omit<GetBotUsageResult, 'entries'> &
  Readonly<{
    entries: readonly BotUsageLedgerEntry[];
  }>;

export type RunSnapshotLifecycleState =
  | 'active'
  | 'completed'
  | 'stopped'
  | 'failed';

/**
 * Immutable per-run model snapshot pinned at run acceptance.
 * Saving new bot model defaults NEVER mutates in-flight (`activeRunModelVersion`)
 * or historical (`historicalModelVersion`) snapshots.
 */
export type RunModelSnapshot = Readonly<{
  tenantId: string;
  runId: string;
  requestId: string;
  botId: string;
  actorId: string;
  space: Wb30Space;
  modelRevisionSnapshot: string;
  configuredModelId: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
  connectionId: string;
  billingOwner: string;
  runState: RunSnapshotLifecycleState;
  capturedAt: string;
  finalizedAt: string | null;
}>;

export type BudgetReservationState =
  | 'reserved'
  | 'settled'
  | 'released'
  | 'rejected';

export type BudgetReservationRecord = Readonly<{
  reservationId: string;
  tenantId: string;
  requestId: string;
  runId: string;
  botId: string;
  actorId: string;
  billingOwner: string;
  space: Wb30Space;
  currency: string;
  budgetLimitCents: number | null;
  reservedCents: number;
  settledCents: number | null;
  state: BudgetReservationState;
  modelRevisionSnapshot: string;
  configuredModelId: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
  connectionId: string;
  settlementReceiptId: string | null;
  settlementRevision: number;
  createdAt: string;
  settledAt: string | null;
  updatedAt: string;
}>;

export type BillingOwnerBudgetSummary = Readonly<{
  tenantId: string;
  billingOwner: string;
  currency: string;
  limitCents: number | null;
  reservedCents: number;
  settledCents: number;
  usedCents: number;
  remainingCents: number | null;
  activeReservationCount: number;
}>;

export type ReserveBudgetCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    runId: string;
    requestId: string;
    estimatedCostCents: number;
    currency: string;
    actualExecutionChannel: Wb30ExecutionChannel;
    actualModelVersion: string;
    billingOwner?: string;
    conversationId?: string | null;
  }>;

export type ReserveBudgetResult = Readonly<{
  receipt: Wb30Receipt;
  reservation: BudgetReservationRecord;
  snapshot: RunModelSnapshot;
  ownerBudget: BillingOwnerBudgetSummary;
}>;

export type SettleBudgetCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    runId: string;
    requestId: string;
    settlementReceiptId: string;
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    cachedInputTokens?: number | null;
    actualModelVersion?: string;
    actualCostCents: number | null;
    currency: string | null;
    conversationId?: string | null;
    runState?: Exclude<RunSnapshotLifecycleState, 'active'>;
    recordedAt?: string;
  }>;

export type SettleBudgetResult = Readonly<{
  receipt: Wb30Receipt;
  reservation: BudgetReservationRecord;
  ledgerEntry: BotUsageLedgerEntry;
  ownerBudget: BillingOwnerBudgetSummary;
  corrected: boolean;
  deduplicated: boolean;
}>;

export type ReleaseBudgetCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    runId: string;
    requestId: string;
    reason: string;
    runState?: 'stopped' | 'failed';
  }>;

export type ReleaseBudgetResult = Readonly<{
  receipt: Wb30Receipt;
  reservation: BudgetReservationRecord;
  ownerBudget: BillingOwnerBudgetSummary;
}>;

export type RecordUsageFromRunCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    runId: string;
    requestId: string;
    receiptId: string;
    conversationId?: string | null;
    modelRevisionSnapshot: string;
    configuredModelId: string;
    actualExecutionChannel: Wb30ExecutionChannel;
    actualModelVersion: string;
    connectionId: string;
    billingOwner: string;
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    cachedInputTokens?: number | null;
    costCents: number | null;
    currency: string | null;
    recordedAt?: string;
    runState?: RunSnapshotLifecycleState;
  }>;

export type RecordUsageFromRunResult = Readonly<{
  receipt: Wb30Receipt;
  entry: BotUsageLedgerEntry;
  snapshot: RunModelSnapshot;
  deduplicated: boolean;
  corrected: boolean;
}>;

export type ReconcileLateReceiptCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    runId: string;
    requestId: string;
    receiptId: string;
    inputTokens?: number | null;
    outputTokens?: number | null;
    totalTokens?: number | null;
    costCents: number | null;
    currency: string | null;
  }>;

export type ReconcileLateReceiptResult = Readonly<{
  receipt: Wb30Receipt;
  entry: BotUsageLedgerEntry;
  reservation: BudgetReservationRecord | null;
  ownerBudget: BillingOwnerBudgetSummary | null;
  corrected: boolean;
  deduplicated: boolean;
}>;

/**
 * Cross-slice budget & unique-request ledger port for A1/I-B composition.
 */
export interface ModelBudgetAndLedgerPort {
  reserveBudget(
    actor: Wb30ActorContext,
    cmd: ReserveBudgetCmd,
  ): Promise<Wb30Result<ReserveBudgetResult>>;

  settleBudget(
    actor: Wb30ActorContext,
    cmd: SettleBudgetCmd,
  ): Promise<Wb30Result<SettleBudgetResult>>;

  releaseBudget(
    actor: Wb30ActorContext,
    cmd: ReleaseBudgetCmd,
  ): Promise<Wb30Result<ReleaseBudgetResult>>;

  recordUsageFromRun(
    actor: Wb30ActorContext,
    cmd: RecordUsageFromRunCmd,
  ): Promise<Wb30Result<RecordUsageFromRunResult>>;

  reconcileLateReceipt(
    actor: Wb30ActorContext,
    cmd: ReconcileLateReceiptCmd,
  ): Promise<Wb30Result<ReconcileLateReceiptResult>>;

  getRunModelSnapshot(
    actor: Wb30ActorContext,
    input: Readonly<{ runId: string }>,
  ): Promise<Wb30Result<RunModelSnapshot>>;

  getBillingOwnerBudgetSummary(
    actor: Wb30ActorContext,
    input: Readonly<{
      billingOwner: string;
      currency: string;
      space: Wb30Space;
    }>,
  ): Promise<Wb30Result<BillingOwnerBudgetSummary>>;
}

export type {
  GetBotModelResult,
  GetBotUsageQuery,
  GetBotUsageResult,
  PatchBotModelCmd,
  PatchBotModelResult,
};
