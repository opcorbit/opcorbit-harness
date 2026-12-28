import {
  INTERNAL_SELF_USE_NOTICE,
  type Actor,
  type ExecutionMode,
} from '@contracts/identity';
import type {
  MeteringAccountKind,
  MeteringCurrency,
  MeteringReservationStatus,
} from './ledger';

export type UsageRollupDimension =
  | 'answer'
  | 'conversation'
  | 'bot'
  | 'workItem'
  | 'project'
  | 'executionPath'
  | 'model';

export type UsageChannelSource =
  | 'byok_api'
  | 'byos_agy'
  | 'byos_codex'
  | 'n1x_vllm';

export type UsageBillingBasis =
  | 'currency_api'
  | 'subscription_quota'
  | 'local_compute_time';

export type UsageCostStatus =
  | 'settled'
  | 'reserved_pending'
  | 'pending_remote_unknown'
  | 'manual_closed'
  | 'reconciled_after_manual_close'
  | 'subscription_quota_only'
  | 'local_compute_only'
  | 'released_unexecuted';

export type ActualModelVisibility =
  | 'verified_receipt'
  | 'client_native_version_hidden'
  | 'mismatch_anomaly';

export type LeafOutcomeStatus =
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'retried'
  | 'pending_unknown'
  | 'manual_closed';

export type UsagePeriodPreset =
  | 'all'
  | 'today'
  | 'last_7d'
  | 'this_month'
  | 'custom';

export interface SubscriptionQuotaSnapshot {
  eligible: boolean | null;
  eligibilityVerified: boolean;
  remainingQuotaLabel: string | null;
  quotaSourceStatus: 'known' | 'unavailable_unknown';
  updatedAt: string | null;
}

export interface ModelReceiptValidationInput {
  requestedModel: string;
  actualModel: string | null;
  approvedModelBinding?: string | null;
  executionPath: ExecutionMode;
  requireStrictBindingProof?: boolean;
}

export interface ModelReceiptValidationResult {
  ok: boolean;
  requestedModel: string;
  actualModel: string | null;
  actualModelDisplay: string;
  visibility: ActualModelVisibility;
  blocksSubsequentCalls: boolean;
  blocksApprovalPromotion: boolean;
  blocksRealConnection: boolean;
  reason: string | null;
}

/**
 * US-063: Model provenance & receipt verification.
 * - NEVER copies `requestedModel` into `actualModel`.
 * - When a subscription client cannot surface exact version, explicitly marks `版本不可见`.
 * - If verifiable actual model mismatches approved binding, halts follow-up calls and blocks approval promotion.
 */
export function validateModelReceiptBinding(
  input: ModelReceiptValidationInput,
): ModelReceiptValidationResult {
  const actual = input.actualModel?.trim() || null;
  const approved = input.approvedModelBinding?.trim() || null;

  if (actual !== null) {
    if (approved && actual !== approved) {
      return {
        ok: false,
        requestedModel: input.requestedModel,
        actualModel: actual,
        actualModelDisplay: actual,
        visibility: 'mismatch_anomaly',
        blocksSubsequentCalls: true,
        blocksApprovalPromotion: true,
        blocksRealConnection: false,
        reason: `实际模型 "${actual}" 与已批准绑定 "${approved}" 不符，已中止后续调用并禁止推进审批`,
      };
    }

    return {
      ok: true,
      requestedModel: input.requestedModel,
      actualModel: actual,
      actualModelDisplay: actual,
      visibility: 'verified_receipt',
      blocksSubsequentCalls: false,
      blocksApprovalPromotion: false,
      blocksRealConnection: false,
      reason: null,
    };
  }

  // Actual model version is unavailable from client/provider receipt
  if (input.requireStrictBindingProof) {
    return {
      ok: false,
      requestedModel: input.requestedModel,
      actualModel: null,
      actualModelDisplay: '版本不可见',
      visibility: 'client_native_version_hidden',
      blocksSubsequentCalls: true,
      blocksApprovalPromotion: true,
      blocksRealConnection: true,
      reason: '无法证明必需的模型绑定，禁止实接正式通道',
    };
  }

  return {
    ok: true,
    requestedModel: input.requestedModel,
    actualModel: null,
    actualModelDisplay: '版本不可见',
    visibility: 'client_native_version_hidden',
    blocksSubsequentCalls: false,
    blocksApprovalPromotion: input.executionPath === 'byos_internal_self_use',
    blocksRealConnection: false,
    reason: null,
  };
}

export interface LeafMeteringEventInput {
  leafRequestId: string;
  operationId: string;
  reservationId?: string | null;
  tenantId: string;
  projectId: string;
  projectName?: string;
  workItemId: string;
  workItemTitle?: string;
  branchId?: string | null;
  conversationId: string;
  conversationTitle?: string;
  answerId: string;
  answerLabel?: string;
  turnIndex?: number;
  botId: string;
  botName: string;
  runId: string;
  actorId: string;
  connectionId: string;
  executionPath: ExecutionMode;
  channelSource: UsageChannelSource;
  accountId: string;
  accountKind: MeteringAccountKind;
  byosClient?: 'agy' | 'codex' | null;
  requestedModel: string;
  actualModel?: string | null;
  approvedModelBinding?: string | null;
  stopReason: string;
  outcomeStatus: LeafOutcomeStatus;
  billingBasis: UsageBillingBasis;
  currency: MeteringCurrency | null;
  costStatus: UsageCostStatus;
  settledCostMicros: number | null;
  heldReservationMicros: number;
  unknownCostUpperBoundMicros: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
  toolCallCount?: number;
  durationMs: number;
  computeUnitLabel?: string | null;
  subscriptionQuotaSnapshot?: SubscriptionQuotaSnapshot | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface LeafMeteringRecord {
  leafRequestId: string;
  operationId: string;
  reservationId: string | null;
  tenantId: string;
  projectId: string;
  projectName: string;
  workItemId: string;
  workItemTitle: string;
  branchId: string | null;
  conversationId: string;
  conversationTitle: string;
  answerId: string;
  answerLabel: string;
  turnIndex: number;
  botId: string;
  botName: string;
  runId: string;
  actorId: string;
  connectionId: string;
  executionPath: ExecutionMode;
  channelSource: UsageChannelSource;
  accountId: string;
  accountKind: MeteringAccountKind;
  byosClient: 'agy' | 'codex' | null;
  requestedModel: string;
  actualModel: string | null;
  actualModelDisplay: string;
  actualModelVisibility: ActualModelVisibility;
  approvedModelBinding: string | null;
  modelBindingAnomaly: boolean;
  blocksApprovalPromotion: boolean;
  stopReason: string;
  outcomeStatus: LeafOutcomeStatus;
  billingBasis: UsageBillingBasis;
  currency: MeteringCurrency | null;
  costStatus: UsageCostStatus;
  settledCostMicros: number | null;
  heldReservationMicros: number;
  /** NEVER coerced to 0 while costStatus is pending/unknown/manual_closed. */
  unknownCostUpperBoundMicros: number;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Sub-item of inputTokens — NEVER double-added into totalTokens. */
  cachedInputTokens: number | null;
  /** Sub-item of outputTokens — NEVER double-added into totalTokens. */
  reasoningTokens: number | null;
  totalTokens: number | null;
  tokenAccountingStatus: 'known' | 'partial_missing' | 'unknown';
  missingTokenFields: Array<'inputTokens' | 'outputTokens' | 'totalTokens'>;
  /** Always 1 per unique leaf model request; NEVER conflated with toolCallCount. */
  modelCallCount: 1;
  toolCallCount: number;
  durationMs: number;
  computeUnitLabel: string | null;
  subscriptionQuotaSnapshot: SubscriptionQuotaSnapshot | null;
  duplicateDeliveryCount: number;
  internalSelfUseNotice: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CurrencyCostTotals {
  currency: MeteringCurrency;
  settledCostMicros: number;
  heldReservationMicros: number;
  unknownCostUpperBoundMicros: number;
  worstCaseExposureMicros: number;
}

export interface UsageRollupBucket {
  key: string;
  label: string;
  dimension: UsageRollupDimension;
  metadata: Record<string, string | number | boolean | null>;
  leafRequestCount: number;
  modelCallCount: number;
  toolCallCount: number;
  runCount: number;
  stoppedOrFailedCount: number;
  pendingUnknownCount: number;
  modelMismatchAnomalyCount: number;
  durationMsTotal: number;
  localComputeDurationMs: number;
  tokens: {
    knownInputTokens: number;
    knownOutputTokens: number;
    knownCachedInputTokens: number;
    knownReasoningTokens: number;
    knownTotalTokens: number;
    unknownTokenRequestCount: number;
    partialTokenRequestCount: number;
  };
  costsByCurrency: Record<MeteringCurrency, CurrencyCostTotals>;
  activeCurrencies: MeteringCurrency[];
  hasMixedCurrencies: boolean;
  /** Non-zero single-currency settled sum (CNY default if single/empty, null when mixed currencies). */
  settledCostMicros: number | null;
  /** Total held reservations across single currency (null if mixed currencies). */
  heldReservationMicros: number | null;
  /** Dedicated unknown-cost upper bound (NEVER counted as 0 when unresolved exposure exists; null if mixed currencies). */
  unknownCostUpperBoundMicros: number | null;
  subscriptionUsage: {
    requestCount: number;
    agyRequestCount: number;
    codexRequestCount: number;
    unknownTokenCount: number;
    eligibilityVerifiedCount: number;
    eligibilityUnverifiedCount: number;
    quotaUnavailableCount: number;
  };
  localComputeUsage: {
    requestCount: number;
    durationMs: number;
    pricingLabel: '本地算力耗时计量（非免费）';
  };
  leafRequestIds: string[];
}

export interface ChannelSourceBreakdown {
  channelSource: UsageChannelSource;
  executionPath: ExecutionMode;
  label: string;
  billingBasis: UsageBillingBasis;
  requestCount: number;
  modelCallCount: number;
  toolCallCount: number;
  durationMs: number;
  knownTotalTokens: number;
  unknownTokenRequestCount: number;
  costsByCurrency: Record<MeteringCurrency, CurrencyCostTotals>;
  quotaStatusLabel: string;
  quotaSourceStatus: 'known' | 'unavailable_unknown' | 'not_applicable';
  eligibilityStatusLabel: string;
  eligibilityVerified: boolean | null;
  updatedAt: string | null;
  pricingDisclaimer: string;
}

export interface UsageSummaryFilter {
  tenantId: string;
  allowedProjectIds?: readonly string[];
  projectId?: string | null;
  botId?: string | null;
  conversationId?: string | null;
  workItemId?: string | null;
  executionPath?: ExecutionMode | null;
  model?: string | null;
  connectionId?: string | null;
  period?: UsagePeriodPreset;
  startAt?: string | null;
  endAt?: string | null;
  timezone?: string;
  nowMs?: number;
}

export interface UsageSummaryResult {
  generatedAt: string;
  timezone: string;
  period: {
    preset: UsagePeriodPreset;
    startAt: string | null;
    endAt: string | null;
  };
  scope: {
    tenantId: string;
    authorizedProjectIds: string[];
    hiddenDataExcluded: true;
  };
  executionModeDisclaimer: {
    containsByosInternalSelfUse: boolean;
    internalSelfUseNotice: typeof INTERNAL_SELF_USE_NOTICE;
    retryInterceptionSupportedForByos: false;
    externalCustomerDeliveryBlockedForByos: true;
  };
  totals: UsageRollupBucket;
  byAnswer: UsageRollupBucket[];
  byConversation: UsageRollupBucket[];
  byBot: UsageRollupBucket[];
  byWorkItem: UsageRollupBucket[];
  byProject: UsageRollupBucket[];
  byExecutionPath: UsageRollupBucket[];
  byModel: UsageRollupBucket[];
  channelBreakdown: ChannelSourceBreakdown[];
  leafEvents: LeafMeteringRecord[];
  reconciliationCheck: {
    uniqueLeafCount: number;
    parentDoubleCountDetected: false;
    crossDimensionConsistent: boolean;
  };
}

export class UsageRollupError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`[UsageRollup:${code}] ${message}`);
    this.name = 'UsageRollupError';
    this.code = code;
  }
}

function assertNonNegInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new UsageRollupError(
      'INVALID_METRIC_VALUE',
      `${label} must be a non-negative safe integer (received ${String(value)})`,
    );
  }
}

function computeTokenAccounting(input: {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
}): {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  status: 'known' | 'partial_missing' | 'unknown';
  missingFields: Array<'inputTokens' | 'outputTokens' | 'totalTokens'>;
} {
  const inTok = input.inputTokens ?? null;
  const outTok = input.outputTokens ?? null;
  const cachedTok = input.cachedInputTokens ?? null;
  const reasoningTok = input.reasoningTokens ?? null;

  if (inTok !== null) assertNonNegInt(inTok, 'inputTokens');
  if (outTok !== null) assertNonNegInt(outTok, 'outputTokens');
  if (cachedTok !== null) {
    assertNonNegInt(cachedTok, 'cachedInputTokens');
    if (inTok !== null && cachedTok > inTok) {
      throw new UsageRollupError(
        'INVALID_CACHE_SUBITEM',
        `cachedInputTokens (${cachedTok}) cannot exceed inputTokens (${inTok})`,
      );
    }
  }
  if (reasoningTok !== null) {
    assertNonNegInt(reasoningTok, 'reasoningTokens');
    if (outTok !== null && reasoningTok > outTok) {
      throw new UsageRollupError(
        'INVALID_REASONING_SUBITEM',
        `reasoningTokens (${reasoningTok}) cannot exceed outputTokens (${outTok})`,
      );
    }
  }

  const missingFields: Array<'inputTokens' | 'outputTokens' | 'totalTokens'> = [];
  if (inTok === null) missingFields.push('inputTokens');
  if (outTok === null) missingFields.push('outputTokens');

  if (inTok !== null && outTok !== null) {
    // Cached input tokens and reasoning tokens are sub-items and NEVER double-counted!
    return {
      inputTokens: inTok,
      outputTokens: outTok,
      cachedInputTokens: cachedTok,
      reasoningTokens: reasoningTok,
      totalTokens: inTok + outTok,
      status: 'known',
      missingFields: [],
    };
  }

  missingFields.push('totalTokens');
  return {
    inputTokens: inTok,
    outputTokens: outTok,
    cachedInputTokens: cachedTok,
    reasoningTokens: reasoningTok,
    totalTokens: null,
    status: inTok === null && outTok === null ? 'unknown' : 'partial_missing',
    missingFields,
  };
}

function isUnresolvedCostStatus(status: UsageCostStatus): boolean {
  return (
    status === 'reserved_pending' ||
    status === 'pending_remote_unknown' ||
    status === 'manual_closed'
  );
}

function createEmptyCurrencyTotals(
  currency: MeteringCurrency,
): CurrencyCostTotals {
  return {
    currency,
    settledCostMicros: 0,
    heldReservationMicros: 0,
    unknownCostUpperBoundMicros: 0,
    worstCaseExposureMicros: 0,
  };
}

function getExecutionPathLabel(mode: ExecutionMode): string {
  switch (mode) {
    case 'byok':
      return '企业 BYOK API（独立计费）';
    case 'n1x_vllm':
      return '私有化 N1X vLLM（本地算力）';
    case 'byos_internal_self_use':
      return '内部自用订阅通道（BYOS）';
  }
}

function getChannelSourceLabel(source: UsageChannelSource): string {
  switch (source) {
    case 'byok_api':
      return '企业 BYOK API';
    case 'byos_agy':
      return 'Antigravity (agy) 订阅客户端';
    case 'byos_codex':
      return 'Codex 订阅客户端';
    case 'n1x_vllm':
      return 'N1X 私有化 vLLM';
  }
}

function computePeriodBounds(
  preset: UsagePeriodPreset,
  nowMs: number,
  startAt?: string | null,
  endAt?: string | null,
): { startMs: number | null; endMs: number | null; startIso: string | null; endIso: string | null } {
  if (preset === 'all') {
    return { startMs: null, endMs: null, startIso: null, endIso: null };
  }
  if (preset === 'custom') {
    const s = startAt ? Date.parse(startAt) : Number.NaN;
    const e = endAt ? Date.parse(endAt) : Number.NaN;
    const startMs = Number.isFinite(s) ? s : null;
    const endMs = Number.isFinite(e) ? e : null;
    return {
      startMs,
      endMs,
      startIso: startMs !== null ? new Date(startMs).toISOString() : null,
      endIso: endMs !== null ? new Date(endMs).toISOString() : null,
    };
  }

  // Compute day/month boundaries in Asia/Shanghai (+08:00) deterministically
  const shanghaiOffsetMs = 8 * 60 * 60 * 1000;
  const shifted = new Date(nowMs + shanghaiOffsetMs);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();

  let startUtcMs: number;
  if (preset === 'today') {
    startUtcMs = Date.UTC(year, month, day, 0, 0, 0, 0) - shanghaiOffsetMs;
  } else if (preset === 'last_7d') {
    startUtcMs =
      Date.UTC(year, month, day - 6, 0, 0, 0, 0) - shanghaiOffsetMs;
  } else {
    // this_month
    startUtcMs = Date.UTC(year, month, 1, 0, 0, 0, 0) - shanghaiOffsetMs;
  }

  return {
    startMs: startUtcMs,
    endMs: nowMs,
    startIso: new Date(startUtcMs).toISOString(),
    endIso: new Date(nowMs).toISOString(),
  };
}

function aggregateBucket(
  dimension: UsageRollupDimension,
  key: string,
  label: string,
  metadata: Record<string, string | number | boolean | null>,
  records: readonly LeafMeteringRecord[],
): UsageRollupBucket {
  const runIds = new Set<string>();
  const leafRequestIds: string[] = [];

  let modelCallCount = 0;
  let toolCallCount = 0;
  let stoppedOrFailedCount = 0;
  let pendingUnknownCount = 0;
  let modelMismatchAnomalyCount = 0;
  let durationMsTotal = 0;
  let localComputeDurationMs = 0;

  let knownInputTokens = 0;
  let knownOutputTokens = 0;
  let knownCachedInputTokens = 0;
  let knownReasoningTokens = 0;
  let knownTotalTokens = 0;
  let unknownTokenRequestCount = 0;
  let partialTokenRequestCount = 0;

  const costsByCurrency: Record<MeteringCurrency, CurrencyCostTotals> = {
    CNY: createEmptyCurrencyTotals('CNY'),
    USD: createEmptyCurrencyTotals('USD'),
  };
  const activeCurrencySet = new Set<MeteringCurrency>();

  let subReq = 0;
  let agyReq = 0;
  let codexReq = 0;
  let subUnknownTok = 0;
  let subEligVerified = 0;
  let subEligUnverified = 0;
  let subQuotaUnavailable = 0;

  let localReq = 0;

  for (const r of records) {
    leafRequestIds.push(r.leafRequestId);
    runIds.add(r.runId);
    modelCallCount += r.modelCallCount;
    toolCallCount += r.toolCallCount;
    durationMsTotal += r.durationMs;

    if (
      r.outcomeStatus === 'failed' ||
      r.outcomeStatus === 'stopped' ||
      r.outcomeStatus === 'retried'
    ) {
      stoppedOrFailedCount += 1;
    }
    if (isUnresolvedCostStatus(r.costStatus)) {
      pendingUnknownCount += 1;
    }
    if (r.modelBindingAnomaly) {
      modelMismatchAnomalyCount += 1;
    }

    if (r.inputTokens !== null) knownInputTokens += r.inputTokens;
    if (r.outputTokens !== null) knownOutputTokens += r.outputTokens;
    if (r.cachedInputTokens !== null) {
      knownCachedInputTokens += r.cachedInputTokens;
    }
    if (r.reasoningTokens !== null) {
      knownReasoningTokens += r.reasoningTokens;
    }
    if (r.totalTokens !== null) {
      knownTotalTokens += r.totalTokens;
    } else if (r.tokenAccountingStatus === 'partial_missing') {
      partialTokenRequestCount += 1;
      unknownTokenRequestCount += 1;
    } else {
      unknownTokenRequestCount += 1;
    }

    if (r.billingBasis === 'currency_api' && r.currency !== null) {
      activeCurrencySet.add(r.currency);
      const curr = costsByCurrency[r.currency];
      const settled = r.settledCostMicros ?? 0;
      const held = r.heldReservationMicros;
      const upper = isUnresolvedCostStatus(r.costStatus)
        ? Math.max(r.unknownCostUpperBoundMicros, held)
        : 0;

      curr.settledCostMicros += settled;
      curr.heldReservationMicros += held;
      curr.unknownCostUpperBoundMicros += upper;
      curr.worstCaseExposureMicros += settled + Math.max(held, upper);
    } else if (r.billingBasis === 'subscription_quota') {
      subReq += 1;
      if (r.channelSource === 'byos_agy') agyReq += 1;
      if (r.channelSource === 'byos_codex') codexReq += 1;
      if (r.totalTokens === null) subUnknownTok += 1;
      if (r.subscriptionQuotaSnapshot?.eligibilityVerified) {
        subEligVerified += 1;
      } else {
        subEligUnverified += 1;
      }
      if (
        !r.subscriptionQuotaSnapshot ||
        r.subscriptionQuotaSnapshot.quotaSourceStatus === 'unavailable_unknown'
      ) {
        subQuotaUnavailable += 1;
      }
    } else if (r.billingBasis === 'local_compute_time') {
      localReq += 1;
      localComputeDurationMs += r.durationMs;
    }
  }

  const activeCurrencies = Array.from(activeCurrencySet).sort();
  const hasMixedCurrencies = activeCurrencies.length > 1;
  const singleCurrency =
    activeCurrencies.length === 1 ? activeCurrencies[0]! : 'CNY';

  return {
    key,
    label,
    dimension,
    metadata,
    leafRequestCount: records.length,
    modelCallCount,
    toolCallCount,
    runCount: runIds.size,
    stoppedOrFailedCount,
    pendingUnknownCount,
    modelMismatchAnomalyCount,
    durationMsTotal,
    localComputeDurationMs,
    tokens: {
      knownInputTokens,
      knownOutputTokens,
      knownCachedInputTokens,
      knownReasoningTokens,
      knownTotalTokens,
      unknownTokenRequestCount,
      partialTokenRequestCount,
    },
    costsByCurrency,
    activeCurrencies,
    hasMixedCurrencies,
    settledCostMicros: hasMixedCurrencies
      ? null
      : costsByCurrency[singleCurrency].settledCostMicros,
    heldReservationMicros: hasMixedCurrencies
      ? null
      : costsByCurrency[singleCurrency].heldReservationMicros,
    unknownCostUpperBoundMicros: hasMixedCurrencies
      ? null
      : costsByCurrency[singleCurrency].unknownCostUpperBoundMicros,
    subscriptionUsage: {
      requestCount: subReq,
      agyRequestCount: agyReq,
      codexRequestCount: codexReq,
      unknownTokenCount: subUnknownTok,
      eligibilityVerifiedCount: subEligVerified,
      eligibilityUnverifiedCount: subEligUnverified,
      quotaUnavailableCount: subQuotaUnavailable,
    },
    localComputeUsage: {
      requestCount: localReq,
      durationMs: localComputeDurationMs,
      pricingLabel: '本地算力耗时计量（非免费）',
    },
    leafRequestIds,
  };
}

/**
 * Hierarchical leaf-request metering rollup store (`US-063..068, US-103, US-105`).
 *
 * Non-negotiable invariants:
 * - Only leaf requests are ingested (parent totals are NEVER counted as an extra row).
 * - Deduplicates by `leafRequestId` — duplicate/late receipts update the SAME record without double charging.
 * - Unknown costs NEVER coerce to 0; `unknownCostUpperBoundMicros` is tracked explicitly.
 * - Different currencies (`CNY` vs `USD`) and different billing units (currency / subscription / local compute)
 *   are NEVER mixed into a single scalar.
 * - Cached input tokens & reasoning tokens are sub-items, NEVER double-counted into `totalTokens`.
 * - Tool call counts are NEVER added to model call counts or converted to tokens.
 * - Query results strictly honor caller `allowedProjectIds` with zero cross-project inference leakage.
 */
export class UsageRollupStore {
  private readonly recordsByLeafId = new Map<string, LeafMeteringRecord>();
  private readonly leafIdByReservationId = new Map<string, string>();
  private readonly leafIdByOperationId = new Map<string, string>();
  private readonly nowMs: () => number;

  constructor(options?: { nowMs?: () => number }) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  /**
   * Records a new leaf request or deduplicates / reconciles a repeat or late receipt
   * for the same `leafRequestId` (`US-064, US-068, US-105`).
   */
  recordLeafEvent(input: LeafMeteringEventInput): Readonly<LeafMeteringRecord> {
    assertNonNegInt(input.heldReservationMicros, 'heldReservationMicros');
    assertNonNegInt(
      input.unknownCostUpperBoundMicros,
      'unknownCostUpperBoundMicros',
    );
    assertNonNegInt(input.durationMs, 'durationMs');
    const toolCallCount = input.toolCallCount ?? 0;
    assertNonNegInt(toolCallCount, 'toolCallCount');

    if (input.settledCostMicros !== null) {
      assertNonNegInt(input.settledCostMicros, 'settledCostMicros');
    }

    if (
      input.billingBasis === 'currency_api' &&
      isUnresolvedCostStatus(input.costStatus)
    ) {
      const effectiveUpperBound = Math.max(
        input.unknownCostUpperBoundMicros,
        input.heldReservationMicros,
      );
      if (effectiveUpperBound <= 0) {
        throw new UsageRollupError(
          'ZERO_UNKNOWN_UPPER_BOUND',
          'Unresolved currency cost MUST carry unknownCostUpperBoundMicros > 0 (never counted as 0)',
        );
      }
    }

    const modelValidation = validateModelReceiptBinding({
      requestedModel: input.requestedModel,
      actualModel: input.actualModel ?? null,
      approvedModelBinding: input.approvedModelBinding ?? null,
      executionPath: input.executionPath,
    });

    const tokens = computeTokenAccounting({
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cachedInputTokens: input.cachedInputTokens,
      reasoningTokens: input.reasoningTokens,
    });

    const existing = this.recordsByLeafId.get(input.leafRequestId);
    const now = input.updatedAt ?? this.nowIso();

    if (existing) {
      // Idempotent dedupe or late-receipt reconciliation on the SAME leaf record!
      const isLateSettlement =
        isUnresolvedCostStatus(existing.costStatus) &&
        (input.costStatus === 'settled' ||
          input.costStatus === 'reconciled_after_manual_close');

      const isManualCloseTransition =
        existing.costStatus === 'pending_remote_unknown' &&
        input.costStatus === 'manual_closed';

      if (isLateSettlement || isManualCloseTransition) {
        const updated: LeafMeteringRecord = {
          ...existing,
          costStatus: input.costStatus,
          outcomeStatus: input.outcomeStatus,
          settledCostMicros: input.settledCostMicros,
          heldReservationMicros: input.heldReservationMicros,
          unknownCostUpperBoundMicros: isUnresolvedCostStatus(input.costStatus)
            ? Math.max(
                input.unknownCostUpperBoundMicros,
                input.heldReservationMicros,
              )
            : 0,
          actualModel: modelValidation.actualModel ?? existing.actualModel,
          actualModelDisplay:
            modelValidation.actualModel !== null
              ? modelValidation.actualModelDisplay
              : existing.actualModelDisplay,
          actualModelVisibility:
            modelValidation.actualModel !== null
              ? modelValidation.visibility
              : existing.actualModelVisibility,
          modelBindingAnomaly:
            existing.modelBindingAnomaly ||
            modelValidation.visibility === 'mismatch_anomaly',
          blocksApprovalPromotion:
            existing.blocksApprovalPromotion ||
            modelValidation.blocksApprovalPromotion,
          inputTokens:
            tokens.inputTokens !== null
              ? tokens.inputTokens
              : existing.inputTokens,
          outputTokens:
            tokens.outputTokens !== null
              ? tokens.outputTokens
              : existing.outputTokens,
          cachedInputTokens:
            tokens.cachedInputTokens !== null
              ? tokens.cachedInputTokens
              : existing.cachedInputTokens,
          reasoningTokens:
            tokens.reasoningTokens !== null
              ? tokens.reasoningTokens
              : existing.reasoningTokens,
          totalTokens:
            tokens.totalTokens !== null
              ? tokens.totalTokens
              : existing.totalTokens,
          tokenAccountingStatus:
            tokens.totalTokens !== null
              ? tokens.status
              : existing.tokenAccountingStatus,
          missingTokenFields:
            tokens.totalTokens !== null
              ? tokens.missingFields
              : existing.missingTokenFields,
          updatedAt: now,
        };
        this.recordsByLeafId.set(existing.leafRequestId, updated);
        return Object.freeze({ ...updated });
      }

      // Exact duplicate delivery (e.g. retried webhook or page refresh): increment dedupe counter ONLY, never double charge!
      const deduped: LeafMeteringRecord = {
        ...existing,
        duplicateDeliveryCount: existing.duplicateDeliveryCount + 1,
        updatedAt: existing.updatedAt,
      };
      this.recordsByLeafId.set(existing.leafRequestId, deduped);
      return Object.freeze({ ...deduped });
    }

    const effectiveUpperBound =
      input.billingBasis === 'currency_api' &&
      isUnresolvedCostStatus(input.costStatus)
        ? Math.max(input.unknownCostUpperBoundMicros, input.heldReservationMicros)
        : 0;

    const record: LeafMeteringRecord = {
      leafRequestId: input.leafRequestId,
      operationId: input.operationId,
      reservationId: input.reservationId ?? null,
      tenantId: input.tenantId,
      projectId: input.projectId,
      projectName: input.projectName ?? input.projectId,
      workItemId: input.workItemId,
      workItemTitle: input.workItemTitle ?? input.workItemId,
      branchId: input.branchId ?? null,
      conversationId: input.conversationId,
      conversationTitle: input.conversationTitle ?? input.conversationId,
      answerId: input.answerId,
      answerLabel: input.answerLabel ?? input.answerId,
      turnIndex: input.turnIndex ?? 1,
      botId: input.botId,
      botName: input.botName,
      runId: input.runId,
      actorId: input.actorId,
      connectionId: input.connectionId,
      executionPath: input.executionPath,
      channelSource: input.channelSource,
      accountId: input.accountId,
      accountKind: input.accountKind,
      byosClient: input.byosClient ?? null,
      requestedModel: input.requestedModel,
      actualModel: modelValidation.actualModel,
      actualModelDisplay: modelValidation.actualModelDisplay,
      actualModelVisibility: modelValidation.visibility,
      approvedModelBinding: input.approvedModelBinding ?? null,
      modelBindingAnomaly: modelValidation.visibility === 'mismatch_anomaly',
      blocksApprovalPromotion: modelValidation.blocksApprovalPromotion,
      stopReason: input.stopReason,
      outcomeStatus: input.outcomeStatus,
      billingBasis: input.billingBasis,
      currency: input.currency,
      costStatus: input.costStatus,
      settledCostMicros: input.settledCostMicros,
      heldReservationMicros: input.heldReservationMicros,
      unknownCostUpperBoundMicros: effectiveUpperBound,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      cachedInputTokens: tokens.cachedInputTokens,
      reasoningTokens: tokens.reasoningTokens,
      totalTokens: tokens.totalTokens,
      tokenAccountingStatus: tokens.status,
      missingTokenFields: tokens.missingFields,
      modelCallCount: 1,
      toolCallCount,
      durationMs: input.durationMs,
      computeUnitLabel:
        input.computeUnitLabel ??
        (input.billingBasis === 'local_compute_time'
          ? 'N1X 本地 GPU 算力秒（非免费）'
          : null),
      subscriptionQuotaSnapshot: input.subscriptionQuotaSnapshot ?? null,
      duplicateDeliveryCount: 0,
      internalSelfUseNotice:
        input.executionPath === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
      createdAt: input.createdAt ?? now,
      updatedAt: now,
    };

    this.recordsByLeafId.set(record.leafRequestId, record);
    this.leafIdByOperationId.set(record.operationId, record.leafRequestId);
    if (record.reservationId) {
      this.leafIdByReservationId.set(record.reservationId, record.leafRequestId);
    }

    return Object.freeze({ ...record });
  }

  /**
   * Synchronizes reservation state transitions (`pending_remote_unknown`, `manual_closed`,
   * `reconciled_after_manual_close`, `settled`) onto the linked leaf metering record.
   */
  syncReservationTransition(params: {
    reservationId: string;
    status: MeteringReservationStatus;
    heldMicros: number;
    settledMicros: number | null;
    unknownCostUpperBoundMicros: number | null;
  }): Readonly<LeafMeteringRecord> | null {
    const leafId = this.leafIdByReservationId.get(params.reservationId);
    if (!leafId) return null;
    const existing = this.recordsByLeafId.get(leafId);
    if (!existing) return null;

    let nextCostStatus: UsageCostStatus = existing.costStatus;
    let nextOutcome: LeafOutcomeStatus = existing.outcomeStatus;

    switch (params.status) {
      case 'reserved':
        nextCostStatus = 'reserved_pending';
        nextOutcome = 'pending_unknown';
        break;
      case 'pending_remote_unknown':
        nextCostStatus = 'pending_remote_unknown';
        nextOutcome = 'pending_unknown';
        break;
      case 'manual_closed':
        nextCostStatus = 'manual_closed';
        nextOutcome = 'manual_closed';
        break;
      case 'reconciled_after_manual_close':
        nextCostStatus = 'reconciled_after_manual_close';
        nextOutcome = 'completed';
        break;
      case 'settled':
        nextCostStatus = 'settled';
        nextOutcome = 'completed';
        break;
      case 'released_unexecuted':
        nextCostStatus = 'released_unexecuted';
        nextOutcome = 'stopped';
        break;
    }

    const unresolved = isUnresolvedCostStatus(nextCostStatus);
    const nextUpper = unresolved
      ? Math.max(
          params.unknownCostUpperBoundMicros ?? existing.unknownCostUpperBoundMicros,
          params.heldMicros,
        )
      : 0;

    const updated: LeafMeteringRecord = {
      ...existing,
      costStatus: nextCostStatus,
      outcomeStatus: nextOutcome,
      heldReservationMicros: params.heldMicros,
      settledCostMicros: params.settledMicros,
      unknownCostUpperBoundMicros: nextUpper,
      updatedAt: this.nowIso(),
    };
    this.recordsByLeafId.set(leafId, updated);
    return Object.freeze({ ...updated });
  }

  getLeafRecord(leafRequestId: string): Readonly<LeafMeteringRecord> | undefined {
    const rec = this.recordsByLeafId.get(leafRequestId);
    return rec ? Object.freeze({ ...rec }) : undefined;
  }

  getLeafByReservationId(
    reservationId: string,
  ): Readonly<LeafMeteringRecord> | undefined {
    const leafId = this.leafIdByReservationId.get(reservationId);
    if (!leafId) return undefined;
    return this.getLeafRecord(leafId);
  }

  getLeafByOperationId(
    operationId: string,
  ): Readonly<LeafMeteringRecord> | undefined {
    const leafId = this.leafIdByOperationId.get(operationId);
    if (!leafId) return undefined;
    return this.getLeafRecord(leafId);
  }

  /**
   * Produces the 6-dimension hierarchical rollup (`byAnswer`, `byConversation`,
   * `byBot`, `byWorkItem`, `byProject`, `byExecutionPath`) plus `byModel` and
   * 4-source `channelBreakdown`, strictly filtered to authorized projects.
   */
  summarize(filter: UsageSummaryFilter): UsageSummaryResult {
    const nowMs = filter.nowMs ?? this.nowMs();
    const timezone = filter.timezone ?? 'Asia/Shanghai';
    const periodPreset = filter.period ?? 'all';
    const bounds = computePeriodBounds(
      periodPreset,
      nowMs,
      filter.startAt,
      filter.endAt,
    );

    const allowedSet = filter.allowedProjectIds
      ? new Set(filter.allowedProjectIds)
      : null;

    const filtered: LeafMeteringRecord[] = [];
    for (const rec of this.recordsByLeafId.values()) {
      if (rec.tenantId !== filter.tenantId) continue;
      if (allowedSet && !allowedSet.has(rec.projectId)) continue;
      if (filter.projectId && rec.projectId !== filter.projectId) continue;
      if (filter.botId && rec.botId !== filter.botId) continue;
      if (
        filter.conversationId &&
        rec.conversationId !== filter.conversationId
      ) {
        continue;
      }
      if (filter.workItemId && rec.workItemId !== filter.workItemId) continue;
      if (filter.executionPath && rec.executionPath !== filter.executionPath) {
        continue;
      }
      if (filter.connectionId && rec.connectionId !== filter.connectionId) {
        continue;
      }
      if (filter.model) {
        const matchesModel =
          rec.requestedModel === filter.model ||
          rec.actualModel === filter.model;
        if (!matchesModel) continue;
      }

      const ts = Date.parse(rec.createdAt);
      if (bounds.startMs !== null && Number.isFinite(ts) && ts < bounds.startMs) {
        continue;
      }
      if (bounds.endMs !== null && Number.isFinite(ts) && ts > bounds.endMs) {
        continue;
      }

      filtered.push(Object.freeze({ ...rec }));
    }

    // Deterministic order: newest first for UI readability
    filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const totals = aggregateBucket(
      'project',
      '__all_authorized__',
      '当前权限范围汇总',
      { tenantId: filter.tenantId },
      filtered,
    );

    const groupBy = (
      dimension: UsageRollupDimension,
      keyFn: (r: LeafMeteringRecord) => {
        key: string;
        label: string;
        metadata: Record<string, string | number | boolean | null>;
      },
    ): UsageRollupBucket[] => {
      const map = new Map<
        string,
        {
          label: string;
          metadata: Record<string, string | number | boolean | null>;
          items: LeafMeteringRecord[];
        }
      >();

      for (const r of filtered) {
        const { key, label, metadata } = keyFn(r);
        let entry = map.get(key);
        if (!entry) {
          entry = { label, metadata, items: [] };
          map.set(key, entry);
        }
        entry.items.push(r);
      }

      return Array.from(map.entries())
        .map(([key, entry]) =>
          aggregateBucket(dimension, key, entry.label, entry.metadata, entry.items),
        )
        .sort((a, b) => a.key.localeCompare(b.key));
    };

    const byAnswer = groupBy('answer', (r) => ({
      key: r.answerId,
      label: r.answerLabel,
      metadata: {
        conversationId: r.conversationId,
        workItemId: r.workItemId,
        botId: r.botId,
        turnIndex: r.turnIndex,
      },
    }));

    const byConversation = groupBy('conversation', (r) => ({
      key: r.conversationId,
      label: r.conversationTitle,
      metadata: {
        projectId: r.projectId,
        workItemId: r.workItemId,
      },
    }));

    const byBot = groupBy('bot', (r) => ({
      key: r.botId,
      label: r.botName,
      metadata: {
        projectId: r.projectId,
      },
    }));

    const byWorkItem = groupBy('workItem', (r) => ({
      key: r.workItemId,
      label: r.workItemTitle,
      metadata: {
        projectId: r.projectId,
      },
    }));

    const byProject = groupBy('project', (r) => ({
      key: r.projectId,
      label: r.projectName,
      metadata: {
        tenantId: r.tenantId,
      },
    }));

    const byExecutionPath = groupBy('executionPath', (r) => ({
      key: r.executionPath,
      label: getExecutionPathLabel(r.executionPath),
      metadata: {
        executionPath: r.executionPath,
        isByosInternalSelfUse: r.executionPath === 'byos_internal_self_use',
      },
    }));

    const byModel = groupBy('model', (r) => ({
      key: r.actualModel ?? `${r.requestedModel}（版本不可见）`,
      label: r.actualModel
        ? r.actualModel
        : `${r.requestedModel}（实际版本不可见）`,
      metadata: {
        requestedModel: r.requestedModel,
        actualModel: r.actualModel,
        visibility: r.actualModelVisibility,
      },
    }));

    const channelSources: Array<{
      source: UsageChannelSource;
      executionPath: ExecutionMode;
      billingBasis: UsageBillingBasis;
      pricingDisclaimer: string;
    }> = [
      {
        source: 'byok_api',
        executionPath: 'byok',
        billingBasis: 'currency_api',
        pricingDisclaimer: '按企业独立 BYOK 账户与币种逐笔核算，未知费用单列上界，绝不静默切换账户。',
      },
      {
        source: 'byos_agy',
        executionPath: 'byos_internal_self_use',
        billingBasis: 'subscription_quota',
        pricingDisclaimer:
          '订阅通道不折算虚构单次 API 费用；无官方剩余额度来源时明确标示“未知”，且受内部自用护栏约束。',
      },
      {
        source: 'byos_codex',
        executionPath: 'byos_internal_self_use',
        billingBasis: 'subscription_quota',
        pricingDisclaimer:
          '订阅通道不折算虚构单次 API 费用；无官方剩余额度来源时明确标示“未知”，且受内部自用护栏约束。',
      },
      {
        source: 'n1x_vllm',
        executionPath: 'n1x_vllm',
        billingBasis: 'local_compute_time',
        pricingDisclaimer:
          '私有化 N1X 本地推理按请求数、耗时与算力指标计量，绝不标记为“免费”。',
      },
    ];

    const channelBreakdown: ChannelSourceBreakdown[] = channelSources.map(
      (def) => {
        const items = filtered.filter((r) => r.channelSource === def.source);
        const bucket = aggregateBucket(
          'executionPath',
          def.source,
          getChannelSourceLabel(def.source),
          { channelSource: def.source },
          items,
        );

        const latestItem = items[0] ?? null;
        let quotaStatusLabel = '按独立账户余额与硬上限计量';
        let quotaSourceStatus: ChannelSourceBreakdown['quotaSourceStatus'] =
          'not_applicable';
        let eligibilityStatusLabel = '正式通道已核验';
        let eligibilityVerified: boolean | null = true;
        let updatedAt: string | null = latestItem?.updatedAt ?? null;

        if (def.billingBasis === 'subscription_quota') {
          const snap = latestItem?.subscriptionQuotaSnapshot ?? null;
          if (!snap) {
            quotaSourceStatus = 'unavailable_unknown';
            quotaStatusLabel = '剩余额度：未知（官方客户端未返回额度来源）';
            eligibilityVerified = items.length === 0 ? null : false;
            eligibilityStatusLabel =
              items.length === 0
                ? '暂无调用记录'
                : '执行资格待核（与额度缺失分开记录）';
          } else {
            quotaSourceStatus = snap.quotaSourceStatus;
            quotaStatusLabel =
              snap.quotaSourceStatus === 'known' && snap.remainingQuotaLabel
                ? `剩余额度：${snap.remainingQuotaLabel}`
                : '剩余额度：未知（官方客户端未提供剩余额度）';
            eligibilityVerified = snap.eligibilityVerified;
            eligibilityStatusLabel = snap.eligibilityVerified
              ? '订阅执行资格已核验'
              : '无法证明执行资格（已单独标记）';
            updatedAt = snap.updatedAt ?? updatedAt;
          }
        } else if (def.billingBasis === 'local_compute_time') {
          quotaSourceStatus = 'not_applicable';
          quotaStatusLabel = `本地算力累计 ${(bucket.localComputeDurationMs / 1000).toFixed(1)} 秒（非免费）`;
          eligibilityStatusLabel = '私有化本地算力已就绪';
          eligibilityVerified = true;
        }

        return {
          channelSource: def.source,
          executionPath: def.executionPath,
          label: getChannelSourceLabel(def.source),
          billingBasis: def.billingBasis,
          requestCount: bucket.leafRequestCount,
          modelCallCount: bucket.modelCallCount,
          toolCallCount: bucket.toolCallCount,
          durationMs: bucket.durationMsTotal,
          knownTotalTokens: bucket.tokens.knownTotalTokens,
          unknownTokenRequestCount: bucket.tokens.unknownTokenRequestCount,
          costsByCurrency: bucket.costsByCurrency,
          quotaStatusLabel,
          quotaSourceStatus,
          eligibilityStatusLabel,
          eligibilityVerified,
          updatedAt,
          pricingDisclaimer: def.pricingDisclaimer,
        };
      },
    );

    const sumDimensionLeaves = (buckets: readonly UsageRollupBucket[]) =>
      buckets.reduce((acc, b) => acc + b.leafRequestCount, 0);

    const uniqueLeafCount = filtered.length;
    const crossDimensionConsistent =
      sumDimensionLeaves(byAnswer) === uniqueLeafCount &&
      sumDimensionLeaves(byConversation) === uniqueLeafCount &&
      sumDimensionLeaves(byBot) === uniqueLeafCount &&
      sumDimensionLeaves(byWorkItem) === uniqueLeafCount &&
      sumDimensionLeaves(byProject) === uniqueLeafCount &&
      sumDimensionLeaves(byExecutionPath) === uniqueLeafCount;

    const authorizedProjectIds = filter.allowedProjectIds
      ? [...filter.allowedProjectIds]
      : Array.from(new Set(filtered.map((r) => r.projectId))).sort();

    return {
      generatedAt: new Date(nowMs).toISOString(),
      timezone,
      period: {
        preset: periodPreset,
        startAt: bounds.startIso,
        endAt: bounds.endIso,
      },
      scope: {
        tenantId: filter.tenantId,
        authorizedProjectIds,
        hiddenDataExcluded: true,
      },
      executionModeDisclaimer: {
        containsByosInternalSelfUse: filtered.some(
          (r) => r.executionPath === 'byos_internal_self_use',
        ),
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        retryInterceptionSupportedForByos: false,
        externalCustomerDeliveryBlockedForByos: true,
      },
      totals,
      byAnswer,
      byConversation,
      byBot,
      byWorkItem,
      byProject,
      byExecutionPath,
      byModel,
      channelBreakdown,
      leafEvents: filtered,
      reconciliationCheck: {
        uniqueLeafCount,
        parentDoubleCountDetected: false,
        crossDimensionConsistent,
      },
    };
  }

  /**
   * Convenience helper bound to an authenticated `Actor` so unauthorized projects
   * are strictly stripped before aggregation (`US-066, US-105`).
   */
  summarizeForActor(
    actor: Actor,
    options: Omit<UsageSummaryFilter, 'tenantId' | 'allowedProjectIds'> = {},
  ): UsageSummaryResult {
    return this.summarize({
      ...options,
      tenantId: actor.tenantId,
      allowedProjectIds: actor.allowedProjectIds,
    });
  }
}
