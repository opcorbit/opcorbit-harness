/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unified barrel export for OOH-WB1230-BE-B3 Model Slice.
 */

export {
  ALLOWED_UNAVAILABLE_POLICIES,
  MODEL_CONNECTION_STATUSES,
  MODEL_EXECUTION_CHANNELS,
  type BillingOwnerBudgetSummary,
  type BotUsageLedgerEntry,
  type BotUsageResult,
  type BudgetReservationRecord,
  type BudgetReservationState,
  type GetBotModelResult,
  type GetBotUsageQuery,
  type GetBotUsageResult,
  type ModelBudgetAndLedgerPort,
  type ModelConfigResult,
  type ModelConnectionDescriptor,
  type ModelConnectionStatus,
  type ModelUnavailablePolicyId,
  type PatchBotModelCmd,
  type PatchBotModelResult,
  type ReconcileLateReceiptCmd,
  type ReconcileLateReceiptResult,
  type RecordUsageFromRunCmd,
  type RecordUsageFromRunResult,
  type ReleaseBudgetCmd,
  type ReleaseBudgetResult,
  type ReserveBudgetCmd,
  type ReserveBudgetResult,
  type RunModelSnapshot,
  type RunSnapshotLifecycleState,
  type SettleBudgetCmd,
  type SettleBudgetResult,
  type UsageCostStatus,
} from './types.ts';

export {
  isAllowedUnavailablePolicyId,
  isValidConnectionStatus,
  isValidCurrencyCode,
  isValidExecutionChannel,
  parsePatchBotModelCmd,
  parseReconcileLateReceiptCmd,
  parseRecordUsageFromRunCmd,
  parseReleaseBudgetCmd,
  parseReserveBudgetCmd,
  parseSettleBudgetCmd,
  parseSpaceFromQuery,
  parseUsageTimeRange,
  sameWb30Space,
  wb30SpaceKey,
  type ParsedUsageTimeRange,
} from './validation.ts';

export {
  InMemoryModelStore,
  resolveTotalTokens,
  type ModelStorePort,
  type SeedBotModelInput,
  type SeedConnectionInput,
  type SeedOwnerBudgetInput,
  type SeedRunSnapshotInput,
  type SeedUsageLedgerInput,
  type StoredBotModelRecord,
  type StoredOwnerBudgetRecord,
  type StoredUsageLedgerRecord,
} from './store.ts';

export {
  createModelService,
  type ModelService,
  type ModelServicePorts,
} from './service.ts';

export { WB30_MODEL_ROUTES, registerModelRoutes } from './routes.ts';
