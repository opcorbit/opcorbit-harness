import { createHash, randomUUID } from 'node:crypto';
import type { MeteringReservation } from '@contracts/commands';
import type { Actor, ExecutionMode } from '@contracts/identity';
import {
  InsufficientBalanceError,
  MeteringLedger,
  MeteringLedgerError,
  type ManualCloseResult,
  type MeteringAccountKind,
  type MeteringAccountRecord,
  type MeteringCurrency,
  type MeteringReservationRecord,
  type ResponsibleActorRoleInput,
} from './ledger';
import {
  UsageRollupStore,
  type LeafMeteringEventInput,
  type LeafMeteringRecord,
} from './usage-rollup';

export type BudgetGuardErrorCode =
  | 'BUDGET_INSUFFICIENT'
  | 'UNKNOWN_COST_FREEZE_ACTIVE'
  | 'PRICE_BOUNDARY_UNKNOWN'
  | 'HARD_CAP_UNENFORCEABLE'
  | 'SILENT_FALLBACK_FORBIDDEN'
  | 'PATH_SWITCH_REAUTH_REQUIRED'
  | 'TOOL_QUOTA_EXCEEDED'
  | 'REQUEST_QUOTA_EXCEEDED'
  | 'PER_TURN_CAP_EXCEEDED'
  | 'BINDING_CHANGED_REAUTH_REQUIRED'
  | 'LIMIT_NOT_FOUND'
  | 'VERSION_CONFLICT';

export type BudgetRemediationOption =
  | 'narrow_scope'
  | 'wait_for_release'
  | 'request_additional_budget'
  | 'complete_manual_close_or_reconcile'
  | 'explicit_reauth_new_run';

export class BudgetGuardError extends Error {
  readonly code: BudgetGuardErrorCode;
  readonly shortfallMicros: number | null;
  readonly availableMicros: number | null;
  readonly requestedMicros: number | null;
  readonly suggestedRemediations: readonly BudgetRemediationOption[];
  readonly silentFallbackAttempted = false as const;

  constructor(params: {
    code: BudgetGuardErrorCode;
    message: string;
    shortfallMicros?: number | null;
    availableMicros?: number | null;
    requestedMicros?: number | null;
    suggestedRemediations?: readonly BudgetRemediationOption[];
  }) {
    super(`[BudgetGuard:${params.code}] ${params.message}`);
    this.name = 'BudgetGuardError';
    this.code = params.code;
    this.shortfallMicros = params.shortfallMicros ?? null;
    this.availableMicros = params.availableMicros ?? null;
    this.requestedMicros = params.requestedMicros ?? null;
    this.suggestedRemediations = Object.freeze([
      ...(params.suggestedRemediations ?? []),
    ]);
  }
}

export interface BudgetLimitConfig {
  limitId: string;
  tenantId: string;
  projectId: string;
  accountId: string;
  accountKind: MeteringAccountKind;
  currency: MeteringCurrency;
  version: number;
  hardBudgetCapMicros: number;
  perTurnMaxCostMicros: number;
  maxToolCallsPerTurn: number;
  maxModelRequestsPerTurn: number;
  maxOutputTokensPerRequest: number;
  allowSilentAccountFallback: false;
  allowSilentPathFallback: false;
  updatedBy: string;
  updatedAt: string;
}

export interface BudgetLimitUpdateInput {
  limitId: string;
  expectedVersion: number;
  hardBudgetCapMicros?: number;
  perTurnMaxCostMicros?: number;
  maxToolCallsPerTurn?: number;
  maxModelRequestsPerTurn?: number;
  maxOutputTokensPerRequest?: number;
  updatedBy: string;
}

export interface BudgetPreviewInput {
  tenantId: string;
  projectId: string;
  accountId: string;
  executionPath: ExecutionMode;
  requestedModel: string;
  questionText: string;
  referenceIds: readonly string[];
  estimatedInputTokens: number | null;
  maxOutputTokens: number;
  estimatedCostMicros: number | null;
  maxAllowedCostMicros: number | null;
  requestedToolCalls: number;
  requestedModelRequests: number;
  priceBoundaryKnown: boolean;
}

export interface BudgetPreviewResult {
  /** Preview NEVER invokes the model or mutates ledger reservations (`US-059`). */
  modelInvoked: false;
  accountId: string;
  projectId: string;
  currency: MeteringCurrency;
  executionPath: ExecutionMode;
  requestedModel: string;
  estimatedInputTokens: number | null;
  maxOutputTokens: number;
  knownEstimateMicros: number | null;
  knownEstimateDisplay: string;
  maxAllowedCostMicros: number | null;
  maxAllowedCostDisplay: string;
  availableBudgetMicros: number;
  heldReservationMicros: number;
  unknownExposureMicros: number;
  requestedToolCalls: number;
  maxToolCallsPerTurn: number;
  requestedModelRequests: number;
  maxModelRequestsPerTurn: number;
  bindingDigest: string;
  canDispatch: boolean;
  blockingReasons: string[];
  silentFallbackForbidden: true;
}

export interface DispatchBudgetCheckInput {
  tenantId: string;
  projectId: string;
  accountId: string;
  operationId: string;
  leafOperationId: string;
  executionPath: ExecutionMode;
  requestedModel: string;
  requestedHardCapMicros: number | null;
  hardCapGuaranteed: boolean;
  requestedToolCalls?: number;
  requestedModelRequests?: number;
  branchId?: string;
  fallbackAccountId?: string | null;
  fallbackExecutionPath?: ExecutionMode | null;
  confirmedBindingDigest?: string | null;
  currentBindingDigest?: string | null;
  simulateAsyncDelayMs?: number;
}

export interface PathSwitchInput {
  tenantId: string;
  projectId: string;
  businessGoalId: string;
  previousOperationId: string;
  previousExecutionPath: ExecutionMode;
  targetExecutionPath: ExecutionMode;
  targetAccountId: string;
  explicitUserConfirmed: boolean;
  confirmedBindingDigest: string;
  currentBindingDigest: string;
}

export interface PathSwitchAuthorizationResult {
  authorized: true;
  newRunId: string;
  newOperationId: string;
  businessGoalId: string;
  targetExecutionPath: ExecutionMode;
  targetAccountId: string;
  reauthRecordedAt: string;
}

export interface ToolQuotaClaimResult {
  granted: true;
  turnId: string;
  toolCallId: string;
  remainingToolQuota: number;
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new BudgetGuardError({
      code: 'PER_TURN_CAP_EXCEEDED',
      message: `${label} must be a positive safe integer`,
    });
  }
}

export function computeBudgetBindingDigest(params: {
  questionText: string;
  referenceIds: readonly string[];
  requestedModel: string;
  executionPath: ExecutionMode;
  accountId: string;
  maxAllowedCostMicros: number | null;
  maxToolCalls: number;
  maxModelRequests: number;
}): string {
  const canonical = JSON.stringify({
    questionText: params.questionText.trim(),
    referenceIds: [...params.referenceIds].sort(),
    requestedModel: params.requestedModel.trim(),
    executionPath: params.executionPath,
    accountId: params.accountId,
    maxAllowedCostMicros: params.maxAllowedCostMicros,
    maxToolCalls: params.maxToolCalls,
    maxModelRequests: params.maxModelRequests,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function formatMicrosForPreview(
  micros: number | null,
  currency: MeteringCurrency,
): string {
  if (micros === null) return '未知';
  const symbol = currency === 'USD' ? '$' : '¥';
  return `${symbol}${(micros / 1_000_000).toFixed(2)}`;
}

/**
 * Role K2 Budget & Quota Guard Engine (`US-025, US-059, US-103, #08, #13`).
 *
 * Enforces:
 * - Pre-send budget preview with zero model calls and explicit separation of known estimate vs max cap.
 * - Atomic shared-budget reservation across multiple concurrent Bots / Assistant / Reviewers (`#08`).
 * - Hard-block when unknown-cost reservations freeze an account or operation (`#13`).
 * - Strict prohibition on silent fallback from BYOK to subscription or another billing account.
 * - Step-level atomic tool-quota competition (`US-025`).
 */
export class BudgetGuardEngine {
  private readonly limitsById = new Map<string, BudgetLimitConfig>();
  private readonly limitIdByAccount = new Map<string, string>();
  private readonly reservationMetadata = new Map<
    string,
    {
      projectId: string;
      accountId: string;
      branchId: string | null;
      operationId: string;
    }
  >();
  private readonly turnToolQuotaRemaining = new Map<string, number>();
  private readonly turnToolLocks = new Map<string, Promise<unknown>>();
  private readonly ledger: MeteringLedger;
  private readonly nowMs: () => number;

  constructor(ledger: MeteringLedger, options?: { nowMs?: () => number }) {
    this.ledger = ledger;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  registerLimit(
    input: Omit<
      BudgetLimitConfig,
      'version' | 'allowSilentAccountFallback' | 'allowSilentPathFallback' | 'updatedAt'
    > & { version?: number; updatedAt?: string },
  ): Readonly<BudgetLimitConfig> {
    assertPositiveInt(input.hardBudgetCapMicros, 'hardBudgetCapMicros');
    assertPositiveInt(input.perTurnMaxCostMicros, 'perTurnMaxCostMicros');
    assertPositiveInt(input.maxToolCallsPerTurn, 'maxToolCallsPerTurn');
    assertPositiveInt(input.maxModelRequestsPerTurn, 'maxModelRequestsPerTurn');
    assertPositiveInt(
      input.maxOutputTokensPerRequest,
      'maxOutputTokensPerRequest',
    );

    const record: BudgetLimitConfig = {
      ...input,
      version: input.version ?? 1,
      allowSilentAccountFallback: false,
      allowSilentPathFallback: false,
      updatedAt: input.updatedAt ?? this.nowIso(),
    };

    this.limitsById.set(record.limitId, record);
    this.limitIdByAccount.set(record.accountId, record.limitId);
    return Object.freeze({ ...record });
  }

  getLimit(limitId: string): Readonly<BudgetLimitConfig> | undefined {
    const rec = this.limitsById.get(limitId);
    return rec ? Object.freeze({ ...rec }) : undefined;
  }

  getLimitByAccount(accountId: string): Readonly<BudgetLimitConfig> | undefined {
    const id = this.limitIdByAccount.get(accountId);
    if (!id) return undefined;
    return this.getLimit(id);
  }

  listLimits(filter: {
    tenantId: string;
    allowedProjectIds?: readonly string[];
    projectId?: string | null;
  }): Array<Readonly<BudgetLimitConfig>> {
    const allowed = filter.allowedProjectIds
      ? new Set(filter.allowedProjectIds)
      : null;

    return Array.from(this.limitsById.values())
      .filter((lim) => {
        if (lim.tenantId !== filter.tenantId) return false;
        if (allowed && !allowed.has(lim.projectId)) return false;
        if (filter.projectId && lim.projectId !== filter.projectId) return false;
        return true;
      })
      .map((lim) => Object.freeze({ ...lim }));
  }

  updateLimit(input: BudgetLimitUpdateInput): Readonly<BudgetLimitConfig> {
    const existing = this.limitsById.get(input.limitId);
    if (!existing) {
      throw new BudgetGuardError({
        code: 'LIMIT_NOT_FOUND',
        message: `Budget limit "${input.limitId}" not found`,
      });
    }
    if (existing.version !== input.expectedVersion) {
      throw new BudgetGuardError({
        code: 'VERSION_CONFLICT',
        message: `Budget limit "${input.limitId}" version mismatch: expected v${input.expectedVersion}, current v${existing.version}`,
      });
    }

    const nextHardCap =
      input.hardBudgetCapMicros ?? existing.hardBudgetCapMicros;
    const nextPerTurn =
      input.perTurnMaxCostMicros ?? existing.perTurnMaxCostMicros;
    const nextTools = input.maxToolCallsPerTurn ?? existing.maxToolCallsPerTurn;
    const nextReqs =
      input.maxModelRequestsPerTurn ?? existing.maxModelRequestsPerTurn;
    const nextOutTok =
      input.maxOutputTokensPerRequest ?? existing.maxOutputTokensPerRequest;

    assertPositiveInt(nextHardCap, 'hardBudgetCapMicros');
    assertPositiveInt(nextPerTurn, 'perTurnMaxCostMicros');
    assertPositiveInt(nextTools, 'maxToolCallsPerTurn');
    assertPositiveInt(nextReqs, 'maxModelRequestsPerTurn');
    assertPositiveInt(nextOutTok, 'maxOutputTokensPerRequest');

    const updated: BudgetLimitConfig = {
      ...existing,
      hardBudgetCapMicros: nextHardCap,
      perTurnMaxCostMicros: nextPerTurn,
      maxToolCallsPerTurn: nextTools,
      maxModelRequestsPerTurn: nextReqs,
      maxOutputTokensPerRequest: nextOutTok,
      version: existing.version + 1,
      updatedBy: input.updatedBy,
      updatedAt: this.nowIso(),
    };
    this.limitsById.set(updated.limitId, updated);
    return Object.freeze({ ...updated });
  }

  trackReservation(params: {
    reservationId: string;
    projectId: string;
    accountId: string;
    branchId: string | null;
    operationId: string;
  }): void {
    this.reservationMetadata.set(params.reservationId, { ...params });
  }

  getTrackedReservationsForAccount(
    accountId: string,
  ): Array<Readonly<MeteringReservationRecord>> {
    const result: Array<Readonly<MeteringReservationRecord>> = [];
    for (const [resId, meta] of this.reservationMetadata.entries()) {
      if (meta.accountId !== accountId) continue;
      const rec = this.ledger.getReservation(resId);
      if (rec) result.push(rec);
    }
    return result;
  }

  /**
   * Computes whether an account is frozen due to unresolved `pending_remote_unknown`
   * reservations (`#13`, `C02`). After `manual_closed`, independent sibling branches
   * explicitly whitelisted in `unfreezableIndependentBranches` may proceed on remaining
   * available balance while the original held reservation stays locked!
   */
  getAccountFreezeState(
    accountId: string,
    branchId?: string | null,
  ): {
    frozen: boolean;
    pendingUnknownReservations: Array<Readonly<MeteringReservationRecord>>;
    manualClosedReservations: Array<Readonly<MeteringReservationRecord>>;
    totalUnknownUpperBoundMicros: number;
    blockingReason: string | null;
  } {
    const all = this.getTrackedReservationsForAccount(accountId);
    const pendingUnknown = all.filter(
      (r) => r.status === 'pending_remote_unknown',
    );
    const manualClosed = all.filter((r) => r.status === 'manual_closed');

    let totalUnknownUpperBoundMicros = 0;
    for (const r of pendingUnknown) {
      totalUnknownUpperBoundMicros += Math.max(
        r.unknownCostUpperBoundMicros ?? 0,
        r.heldMicros,
      );
    }
    for (const r of manualClosed) {
      totalUnknownUpperBoundMicros += Math.max(
        r.unknownCostUpperBoundMicros ?? 0,
        r.heldMicros,
      );
    }

    if (pendingUnknown.length > 0) {
      return {
        frozen: true,
        pendingUnknownReservations: pendingUnknown,
        manualClosedReservations: manualClosed,
        totalUnknownUpperBoundMicros,
        blockingReason: `账户存在 ${pendingUnknown.length} 笔远端待核未知费用预占，已冻结新派发，禁止自动切换账户或按零放行`,
      };
    }

    // If only manual_closed reservations remain, block the original branch or any branch NOT explicitly whitelisted
    if (manualClosed.length > 0) {
      const blockedByManualClose = manualClosed.some((r) => {
        if (!branchId) return false;
        if (r.branchId === branchId) return true;
        if (
          r.unfreezableIndependentBranches.length > 0 &&
          !r.unfreezableIndependentBranches.includes(branchId)
        ) {
          return true;
        }
        return false;
      });
      if (blockedByManualClose) {
        return {
          frozen: true,
          pendingUnknownReservations: pendingUnknown,
          manualClosedReservations: manualClosed,
          totalUnknownUpperBoundMicros,
          blockingReason:
            '该分支属于已人工结案但尚未完成对账的关联范围，不可重做原动作；仅无依赖的独立分支可在剩余可用预算内继续',
        };
      }
    }

    return {
      frozen: false,
      pendingUnknownReservations: pendingUnknown,
      manualClosedReservations: manualClosed,
      totalUnknownUpperBoundMicros,
      blockingReason: null,
    };
  }

  /**
   * US-059: Pure pre-send budget preview.
   * NEVER calls any model and NEVER reserves funds.
   */
  previewBudgetBeforeSend(input: BudgetPreviewInput): BudgetPreviewResult {
    const account = this.ledger.getAccountSnapshot(input.accountId);
    const limit = this.getLimitByAccount(input.accountId);
    const freeze = this.getAccountFreezeState(input.accountId);

    const maxToolCallsPerTurn = limit?.maxToolCallsPerTurn ?? 4;
    const maxModelRequestsPerTurn = limit?.maxModelRequestsPerTurn ?? 6;
    const perTurnMaxCostMicros =
      limit?.perTurnMaxCostMicros ?? account.balanceMicros;

    const blockingReasons: string[] = [];

    if (!input.priceBoundaryKnown || input.maxAllowedCostMicros === null) {
      blockingReasons.push(
        '缺少必需预算或无法确认最高价格边界，已阻止派发（禁止按零估计）',
      );
    }

    if (freeze.frozen && freeze.blockingReason) {
      blockingReasons.push(freeze.blockingReason);
    }

    if (input.maxAllowedCostMicros !== null) {
      if (input.maxAllowedCostMicros <= 0) {
        blockingReasons.push('本轮最高允许消耗必须大于 0（不可按零估计）');
      } else {
        if (input.maxAllowedCostMicros > account.availableMicros) {
          const shortfall = input.maxAllowedCostMicros - account.availableMicros;
          blockingReasons.push(
            `可用余额不足：差 ${formatMicrosForPreview(shortfall, account.currency)}（可用 ${formatMicrosForPreview(account.availableMicros, account.currency)}，申请 ${formatMicrosForPreview(input.maxAllowedCostMicros, account.currency)}），可缩小范围、等待释放或另行申请`,
          );
        }
        if (input.maxAllowedCostMicros > perTurnMaxCostMicros) {
          blockingReasons.push(
            `超出单轮预算上限 ${formatMicrosForPreview(perTurnMaxCostMicros, account.currency)}`,
          );
        }
      }
    }

    if (input.requestedToolCalls > maxToolCallsPerTurn) {
      blockingReasons.push(
        `请求工具次数 (${input.requestedToolCalls}) 超出单轮限额 (${maxToolCallsPerTurn})`,
      );
    }

    if (input.requestedModelRequests > maxModelRequestsPerTurn) {
      blockingReasons.push(
        `请求模型调用次数 (${input.requestedModelRequests}) 超出单轮限额 (${maxModelRequestsPerTurn})`,
      );
    }

    if (
      limit &&
      input.maxOutputTokens > limit.maxOutputTokensPerRequest
    ) {
      blockingReasons.push(
        `最大输出 Token (${input.maxOutputTokens}) 超出单次限额 (${limit.maxOutputTokensPerRequest})`,
      );
    }

    const bindingDigest = computeBudgetBindingDigest({
      questionText: input.questionText,
      referenceIds: input.referenceIds,
      requestedModel: input.requestedModel,
      executionPath: input.executionPath,
      accountId: input.accountId,
      maxAllowedCostMicros: input.maxAllowedCostMicros,
      maxToolCalls: input.requestedToolCalls,
      maxModelRequests: input.requestedModelRequests,
    });

    return {
      modelInvoked: false,
      accountId: account.accountId,
      projectId: input.projectId,
      currency: account.currency,
      executionPath: input.executionPath,
      requestedModel: input.requestedModel,
      estimatedInputTokens: input.estimatedInputTokens,
      maxOutputTokens: input.maxOutputTokens,
      knownEstimateMicros: input.estimatedCostMicros,
      knownEstimateDisplay: formatMicrosForPreview(
        input.estimatedCostMicros,
        account.currency,
      ),
      maxAllowedCostMicros: input.maxAllowedCostMicros,
      maxAllowedCostDisplay: formatMicrosForPreview(
        input.maxAllowedCostMicros,
        account.currency,
      ),
      availableBudgetMicros: account.availableMicros,
      heldReservationMicros: account.reservedMicros,
      unknownExposureMicros: freeze.totalUnknownUpperBoundMicros,
      requestedToolCalls: input.requestedToolCalls,
      maxToolCallsPerTurn,
      requestedModelRequests: input.requestedModelRequests,
      maxModelRequestsPerTurn,
      bindingDigest,
      canDispatch: blockingReasons.length === 0,
      blockingReasons,
      silentFallbackForbidden: true,
    };
  }

  /**
   * Atomic shared-budget reservation & quota guard (`US-025, US-059, US-103, #08, #13`).
   * - Never silently falls back to subscription or another account.
   * - Hard-blocks if price boundary unknown, hard cap unenforceable, account frozen by unknown cost,
   *   binding changed after confirmation, or shared budget exhausted.
   */
  async reserveForDispatchAtomic(
    input: DispatchBudgetCheckInput,
  ): Promise<Readonly<MeteringReservationRecord>> {
    // 1. Reject any attempt to silently fall back across accounts or execution paths!
    if (
      (input.fallbackAccountId && input.fallbackAccountId !== input.accountId) ||
      (input.fallbackExecutionPath &&
        input.fallbackExecutionPath !== input.executionPath)
    ) {
      throw new BudgetGuardError({
        code: 'SILENT_FALLBACK_FORBIDDEN',
        message:
          '企业 BYOK 独立计费严禁静默回落至订阅通道或其他付款账户；切换路径须显式再授权并新建运行',
        suggestedRemediations: ['explicit_reauth_new_run'],
      });
    }

    // 2. If question/refs/model binding changed after confirmation -> force re-authorization (`US-025, US-059`)
    if (
      input.confirmedBindingDigest &&
      input.currentBindingDigest &&
      input.confirmedBindingDigest !== input.currentBindingDigest
    ) {
      throw new BudgetGuardError({
        code: 'BINDING_CHANGED_REAUTH_REQUIRED',
        message:
          '确认后问题、引用、模型或预算边界已发生变化，原授权已失效，必须重新确认授权',
        suggestedRemediations: ['explicit_reauth_new_run'],
      });
    }

    // 3. Hard cap must be provably enforceable (`US-059, US-103`)
    if (!input.hardCapGuaranteed) {
      throw new BudgetGuardError({
        code: 'HARD_CAP_UNENFORCEABLE',
        message: '当前路径无法限制最高支出，不承诺硬上限并已阻断依赖硬上限的派发',
        suggestedRemediations: ['narrow_scope', 'explicit_reauth_new_run'],
      });
    }

    if (
      input.requestedHardCapMicros === null ||
      !Number.isSafeInteger(input.requestedHardCapMicros) ||
      input.requestedHardCapMicros <= 0
    ) {
      throw new BudgetGuardError({
        code: 'PRICE_BOUNDARY_UNKNOWN',
        message: '缺少必需预算或价格边界未知，严禁按零估计放行',
        suggestedRemediations: ['request_additional_budget'],
      });
    }

    // 4. Per-turn quota limits check
    const limit = this.getLimitByAccount(input.accountId);
    if (limit) {
      if (input.requestedHardCapMicros > limit.perTurnMaxCostMicros) {
        throw new BudgetGuardError({
          code: 'PER_TURN_CAP_EXCEEDED',
          message: `本轮申请预算 ${input.requestedHardCapMicros} micros 超出单轮上限 ${limit.perTurnMaxCostMicros} micros`,
          requestedMicros: input.requestedHardCapMicros,
          availableMicros: limit.perTurnMaxCostMicros,
          shortfallMicros:
            input.requestedHardCapMicros - limit.perTurnMaxCostMicros,
          suggestedRemediations: ['narrow_scope', 'request_additional_budget'],
        });
      }
      if (
        input.requestedToolCalls !== undefined &&
        input.requestedToolCalls > limit.maxToolCallsPerTurn
      ) {
        throw new BudgetGuardError({
          code: 'TOOL_QUOTA_EXCEEDED',
          message: `工具调用请求数 (${input.requestedToolCalls}) 超出限额 (${limit.maxToolCallsPerTurn})`,
          suggestedRemediations: ['narrow_scope'],
        });
      }
      if (
        input.requestedModelRequests !== undefined &&
        input.requestedModelRequests > limit.maxModelRequestsPerTurn
      ) {
        throw new BudgetGuardError({
          code: 'REQUEST_QUOTA_EXCEEDED',
          message: `模型请求数 (${input.requestedModelRequests}) 超出限额 (${limit.maxModelRequestsPerTurn})`,
          suggestedRemediations: ['narrow_scope'],
        });
      }
    }

    // 5. Unknown-cost account/branch freeze check (`#13`, `C02`)
    const freeze = this.getAccountFreezeState(input.accountId, input.branchId);
    if (freeze.frozen) {
      throw new BudgetGuardError({
        code: 'UNKNOWN_COST_FREEZE_ACTIVE',
        message:
          freeze.blockingReason ??
          '账户因未知费用预占处于冻结状态，已阻断新派发',
        suggestedRemediations: ['complete_manual_close_or_reconcile'],
      });
    }

    // 6. Contention-safe atomic reservation on shared account (`#08`, `US-103`)
    try {
      const reservation = await this.ledger.reserveAtomic({
        accountId: input.accountId,
        tenantId: input.tenantId,
        operationId: input.operationId,
        leafOperationId: input.leafOperationId,
        amountMicros: input.requestedHardCapMicros,
        branchId: input.branchId,
        simulateAsyncDelayMs: input.simulateAsyncDelayMs,
      });

      this.trackReservation({
        reservationId: reservation.reservationId,
        projectId: input.projectId,
        accountId: input.accountId,
        branchId: reservation.branchId,
        operationId: reservation.operationId,
      });

      return reservation;
    } catch (err) {
      if (err instanceof InsufficientBalanceError) {
        const shortfallMicros = err.requestedMicros - err.availableMicros;
        throw new BudgetGuardError({
          code: 'BUDGET_INSUFFICIENT',
          message: `项目共享预算余额不足，差 ${(shortfallMicros / 1_000_000).toFixed(2)} 元（当前可用 ${(err.availableMicros / 1_000_000).toFixed(2)} 元，申请 ${(err.requestedMicros / 1_000_000).toFixed(2)} 元）；不得自动改付款人`,
          availableMicros: err.availableMicros,
          requestedMicros: err.requestedMicros,
          shortfallMicros,
          suggestedRemediations: [
            'narrow_scope',
            'wait_for_release',
            'request_additional_budget',
          ],
        });
      }
      throw err;
    }
  }

  /**
   * US-025: Explicit manual path switch after quota exhaustion.
   * - Hard-blocks if original operation is `pending_remote_unknown` (cannot redo same action on new path!).
   * - Requires explicit user confirmation and unchanged binding digest.
   * - Produces a NEW runId & operationId while preserving the same `businessGoalId`.
   */
  authorizeExplicitPathSwitch(
    input: PathSwitchInput,
  ): PathSwitchAuthorizationResult {
    // Check if previous operation is still pending_remote_unknown
    for (const [resId, meta] of this.reservationMetadata.entries()) {
      if (meta.operationId === input.previousOperationId) {
        const prevRes = this.ledger.getReservation(resId);
        if (prevRes && prevRes.status === 'pending_remote_unknown') {
          throw new BudgetGuardError({
            code: 'UNKNOWN_COST_FREEZE_ACTIVE',
            message:
              '原操作结果仍处于远端待核状态，连新路径也禁止重做同一动作',
            suggestedRemediations: ['complete_manual_close_or_reconcile'],
          });
        }
      }
    }

    if (!input.explicitUserConfirmed) {
      throw new BudgetGuardError({
        code: 'PATH_SWITCH_REAUTH_REQUIRED',
        message: '切换获准执行路径须由用户单独确认并产生新运行，严禁静默切换',
        suggestedRemediations: ['explicit_reauth_new_run'],
      });
    }

    if (input.confirmedBindingDigest !== input.currentBindingDigest) {
      throw new BudgetGuardError({
        code: 'BINDING_CHANGED_REAUTH_REQUIRED',
        message: '确认后问题或引用已变更，必须重新授权后才可切路径执行',
        suggestedRemediations: ['explicit_reauth_new_run'],
      });
    }

    // Target account must also not be frozen
    const targetFreeze = this.getAccountFreezeState(input.targetAccountId);
    if (targetFreeze.frozen) {
      throw new BudgetGuardError({
        code: 'UNKNOWN_COST_FREEZE_ACTIVE',
        message:
          targetFreeze.blockingReason ??
          '目标路径账户存在未知费用冻结，禁止派发',
        suggestedRemediations: ['complete_manual_close_or_reconcile'],
      });
    }

    return {
      authorized: true,
      newRunId: `run_switch_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      newOperationId: `op_switch_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      businessGoalId: input.businessGoalId,
      targetExecutionPath: input.targetExecutionPath,
      targetAccountId: input.targetAccountId,
      reauthRecordedAt: this.nowIso(),
    };
  }

  /**
   * US-025 (`#08`): Step-level atomic tool-quota competition.
   * When only 1 tool call quota remains and 2 tools compete in the same step,
   * ONLY the first compliant tool succeeds; the second is deterministically rejected.
   */
  initTurnToolQuota(turnId: string, maxTools: number): void {
    assertPositiveInt(maxTools, 'maxTools');
    this.turnToolQuotaRemaining.set(turnId, maxTools);
  }

  getRemainingToolQuota(turnId: string): number {
    return this.turnToolQuotaRemaining.get(turnId) ?? 0;
  }

  async claimToolQuotaAtomic(
    turnId: string,
    toolCallId: string,
    simulateAsyncDelayMs = 0,
  ): Promise<ToolQuotaClaimResult> {
    const prev = this.turnToolLocks.get(turnId) ?? Promise.resolve();
    const run = async (): Promise<ToolQuotaClaimResult> => {
      if (simulateAsyncDelayMs > 0) {
        await new Promise((r) => setTimeout(r, simulateAsyncDelayMs));
      }
      const remaining = this.turnToolQuotaRemaining.get(turnId) ?? 0;
      if (remaining <= 0) {
        throw new BudgetGuardError({
          code: 'TOOL_QUOTA_EXCEEDED',
          message: `工具调用 "${toolCallId}" 超出本轮剩余工具额度（剩余 0），不记成功`,
          suggestedRemediations: ['explicit_reauth_new_run'],
        });
      }
      const next = remaining - 1;
      this.turnToolQuotaRemaining.set(turnId, next);
      return {
        granted: true,
        turnId,
        toolCallId,
        remainingToolQuota: next,
      };
    };

    const nextPromise = prev.then(run, run);
    this.turnToolLocks.set(
      turnId,
      nextPromise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return nextPromise;
  }
}

export interface ReservationViewRecord {
  reservation: Readonly<MeteringReservationRecord>;
  contractReservation: MeteringReservation;
  projectId: string;
  workItemId: string | null;
  botName: string | null;
  accountSnapshot: Readonly<MeteringAccountRecord>;
}

/**
 * Unified runtime service wiring `MeteringLedger` (`ledger.ts`), `UsageRollupStore`
 * (`usage-rollup.ts`), and `BudgetGuardEngine` (`budget-limits.ts`) for `/api/v1/usage/**`,
 * `/api/v1/metering/**`, and SSR `/usage` rendering.
 */
export class MeteringRuntimeService {
  readonly ledger: MeteringLedger;
  readonly rollup: UsageRollupStore;
  readonly budgetGuard: BudgetGuardEngine;
  readonly excludedTicketOperationIds = new Set<string>();
  private readonly reservationContext = new Map<
    string,
    { projectId: string; workItemId: string | null; botName: string | null }
  >();
  private readonly accountProjectMap = new Map<string, string>();

  constructor(options?: { seedSyntheticDemo?: boolean; nowMs?: () => number }) {
    this.ledger = new MeteringLedger({
      nowMs: options?.nowMs,
      onOperationExcluded: (operationId) => {
        this.excludedTicketOperationIds.add(operationId);
      },
    });
    this.rollup = new UsageRollupStore({ nowMs: options?.nowMs });
    this.budgetGuard = new BudgetGuardEngine(this.ledger, {
      nowMs: options?.nowMs,
    });

    if (options?.seedSyntheticDemo !== false) {
      this.seedSyntheticFixtures();
    }
  }

  registerAccountProject(accountId: string, projectId: string): void {
    this.accountProjectMap.set(accountId, projectId);
  }

  getProjectIdForAccount(accountId: string): string | null {
    return this.accountProjectMap.get(accountId) ?? null;
  }

  getReservationContext(reservationId: string): {
    projectId: string;
    workItemId: string | null;
    botName: string | null;
  } | null {
    return this.reservationContext.get(reservationId) ?? null;
  }

  registerReservationContext(params: {
    reservationId: string;
    projectId: string;
    accountId: string;
    branchId: string | null;
    operationId: string;
    workItemId?: string | null;
    botName?: string | null;
  }): void {
    this.reservationContext.set(params.reservationId, {
      projectId: params.projectId,
      workItemId: params.workItemId ?? null,
      botName: params.botName ?? null,
    });
    this.budgetGuard.trackReservation({
      reservationId: params.reservationId,
      projectId: params.projectId,
      accountId: params.accountId,
      branchId: params.branchId,
      operationId: params.operationId,
    });
  }

  listAuthorizedAccounts(actor: Actor): Array<
    Readonly<MeteringAccountRecord> & { projectId: string }
  > {
    const allowed = new Set(actor.allowedProjectIds);
    const out: Array<Readonly<MeteringAccountRecord> & { projectId: string }> =
      [];
    for (const [accountId, projectId] of this.accountProjectMap.entries()) {
      if (!allowed.has(projectId)) continue;
      const snap = this.ledger.getAccountSnapshot(accountId);
      if (snap.tenantId !== actor.tenantId) continue;
      out.push({ ...snap, projectId });
    }
    return out;
  }

  listAuthorizedReservations(
    actor: Actor,
    projectIdFilter?: string | null,
  ): ReservationViewRecord[] {
    const allowed = new Set(actor.allowedProjectIds);
    const out: ReservationViewRecord[] = [];
    for (const [resId, ctx] of this.reservationContext.entries()) {
      if (!allowed.has(ctx.projectId)) continue;
      if (projectIdFilter && ctx.projectId !== projectIdFilter) continue;
      const rec = this.ledger.getReservation(resId);
      if (!rec || rec.tenantId !== actor.tenantId) continue;
      out.push({
        reservation: rec,
        contractReservation: this.ledger.toContractReservation(resId),
        projectId: ctx.projectId,
        workItemId: ctx.workItemId,
        botName: ctx.botName,
        accountSnapshot: this.ledger.getAccountSnapshot(rec.accountId),
      });
    }
    return out.sort((a, b) =>
      b.reservation.updatedAt.localeCompare(a.reservation.updatedAt),
    );
  }

  getAuthorizedReservation(
    actor: Actor,
    reservationId: string,
  ): ReservationViewRecord | null {
    const ctx = this.reservationContext.get(reservationId);
    if (!ctx) return null;
    if (!actor.allowedProjectIds.includes(ctx.projectId)) return null;
    const rec = this.ledger.getReservation(reservationId);
    if (!rec || rec.tenantId !== actor.tenantId) return null;
    return {
      reservation: rec,
      contractReservation: this.ledger.toContractReservation(reservationId),
      projectId: ctx.projectId,
      workItemId: ctx.workItemId,
      botName: ctx.botName,
      accountSnapshot: this.ledger.getAccountSnapshot(rec.accountId),
    };
  }

  /**
   * C02 Responsible-Person Manual Close wired across `MeteringLedger` + `UsageRollupStore`.
   */
  manualCloseReservation(params: {
    reservationId: string;
    manualClosedBy: string;
    actorRole: ResponsibleActorRoleInput;
    riskAcceptanceNote: string;
    unknownCostUpperBoundMicros: number;
    independentBranchIds?: readonly string[];
    executionMode?: ExecutionMode;
    policyEpoch?: number;
    controlEpoch?: number;
  }): {
    result: ManualCloseResult;
    contractReservation: MeteringReservation;
    accountSnapshot: Readonly<MeteringAccountRecord>;
    syncedLeaf: Readonly<LeafMeteringRecord> | null;
  } {
    const result = this.ledger.manualClose(params);
    const syncedLeaf = this.rollup.syncReservationTransition({
      reservationId: result.reservation.reservationId,
      status: result.reservation.status,
      heldMicros: result.reservation.heldMicros,
      settledMicros: result.reservation.settledMicros,
      unknownCostUpperBoundMicros:
        result.reservation.unknownCostUpperBoundMicros,
    });

    return {
      result,
      contractReservation: this.ledger.toContractReservation(
        result.reservation.reservationId,
      ),
      accountSnapshot: this.ledger.getAccountSnapshot(
        result.reservation.accountId,
      ),
      syncedLeaf,
    };
  }

  /**
   * Formal billing reconciliation release after `manual_closed` (`C02`).
   * Keeps `operationId` permanently excluded from ticket re-issuance.
   */
  reconcileReleaseReservation(params: {
    reservationId: string;
    reconciliationRef: string;
    reconciledCostMicros: number;
    reconciledBy: string;
    executionMode?: ExecutionMode;
    policyEpoch?: number;
    controlEpoch?: number;
  }): {
    reservation: Readonly<MeteringReservationRecord>;
    contractReservation: MeteringReservation;
    accountSnapshot: Readonly<MeteringAccountRecord>;
    syncedLeaf: Readonly<LeafMeteringRecord> | null;
    permanentlyExcludedOperationId: string;
  } {
    const reservation = this.ledger.releaseReservationAfterReconcile(params);
    const syncedLeaf = this.rollup.syncReservationTransition({
      reservationId: reservation.reservationId,
      status: reservation.status,
      heldMicros: reservation.heldMicros,
      settledMicros: reservation.settledMicros,
      unknownCostUpperBoundMicros: 0,
    });

    return {
      reservation,
      contractReservation: this.ledger.toContractReservation(
        reservation.reservationId,
      ),
      accountSnapshot: this.ledger.getAccountSnapshot(reservation.accountId),
      syncedLeaf,
      permanentlyExcludedOperationId: reservation.operationId,
    };
  }

  /**
   * Seeds deterministic synthetic metering fixtures matching `fixtures/v1/opportunities.json`
   * (`tenant_synth_001`, `proj_synth_pilot_a`, `proj_synth_pilot_b`).
   */
  private seedSyntheticFixtures(): void {
    const tenantId = 'tenant_synth_001';

    // 1. Project A BYOK Enterprise Account (CNY, initial 50.00 CNY)
    this.ledger.createAccount({
      accountId: 'acct_byok_pilot_a',
      tenantId,
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      initialBalanceMicros: 50_000_000,
    });
    this.registerAccountProject('acct_byok_pilot_a', 'proj_synth_pilot_a');

    this.budgetGuard.registerLimit({
      limitId: 'lim_pilot_a_byok',
      tenantId,
      projectId: 'proj_synth_pilot_a',
      accountId: 'acct_byok_pilot_a',
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      hardBudgetCapMicros: 50_000_000,
      perTurnMaxCostMicros: 12_000_000,
      maxToolCallsPerTurn: 6,
      maxModelRequestsPerTurn: 8,
      maxOutputTokensPerRequest: 8192,
      updatedBy: 'single_sme_owner',
      updatedAt: '2026-12-27T09:00:00.000Z',
    });

    // Project B BYOK Enterprise Account (CNY, isolated for RBAC verification)
    this.ledger.createAccount({
      accountId: 'acct_byok_pilot_b',
      tenantId,
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      initialBalanceMicros: 30_000_000,
    });
    this.registerAccountProject('acct_byok_pilot_b', 'proj_synth_pilot_b');

    this.budgetGuard.registerLimit({
      limitId: 'lim_pilot_b_byok',
      tenantId,
      projectId: 'proj_synth_pilot_b',
      accountId: 'acct_byok_pilot_b',
      accountKind: 'byok_enterprise',
      currency: 'CNY',
      hardBudgetCapMicros: 30_000_000,
      perTurnMaxCostMicros: 8_000_000,
      maxToolCallsPerTurn: 4,
      maxModelRequestsPerTurn: 6,
      maxOutputTokensPerRequest: 4096,
      updatedBy: 'single_sme_owner',
      updatedAt: '2026-12-27T09:00:00.000Z',
    });

    // 2. Settled leaf #1: Research (¥2.00) on Project A
    const resResearch = this.ledger.reserve({
      reservationId: 'res_synth_research_01',
      accountId: 'acct_byok_pilot_a',
      tenantId,
      operationId: 'op_synth_research_01',
      leafOperationId: 'leaf_synth_research_01',
      amountMicros: 2_500_000,
      branchId: 'branch_research',
    });
    this.ledger.settle({
      reservationId: resResearch.reservationId,
      actualCostMicros: 2_000_000,
      providerReceiptRef: 'rcpt_byok_001',
    });
    this.registerReservationContext({
      reservationId: resResearch.reservationId,
      projectId: 'proj_synth_pilot_a',
      accountId: 'acct_byok_pilot_a',
      branchId: 'branch_research',
      operationId: resResearch.operationId,
      workItemId: 'wi_alpha_001',
      botName: '商机查证 Bot',
    });

    // 3. Settled leaf #2: Blind Review 1 (¥3.00) on Project A
    const resReview1 = this.ledger.reserve({
      reservationId: 'res_synth_review_01',
      accountId: 'acct_byok_pilot_a',
      tenantId,
      operationId: 'op_synth_review_01',
      leafOperationId: 'leaf_synth_review_01',
      amountMicros: 3_500_000,
      branchId: 'branch_review_1',
    });
    this.ledger.settle({
      reservationId: resReview1.reservationId,
      actualCostMicros: 3_000_000,
      providerReceiptRef: 'rcpt_byok_002',
    });
    this.registerReservationContext({
      reservationId: resReview1.reservationId,
      projectId: 'proj_synth_pilot_a',
      accountId: 'acct_byok_pilot_a',
      branchId: 'branch_review_1',
      operationId: resReview1.operationId,
      workItemId: 'wi_alpha_001',
      botName: '独立盲审 Bot',
    });

    // 4. Pending Remote Unknown Reservation (¥4.00 held, upper bound ¥4.60) for C02 workflow!
    const resUnknown = this.ledger.reserve({
      reservationId: 'res_c02_pending_001',
      accountId: 'acct_byok_pilot_a',
      tenantId,
      operationId: 'op_c02_remote_timeout_001',
      leafOperationId: 'leaf_c02_remote_timeout_001',
      amountMicros: 4_000_000,
      branchId: 'branch_quote_verify',
    });
    this.ledger.markPendingReconcile({
      reservationId: resUnknown.reservationId,
      reason:
        '远端模型通道在汇总阶段 TCP 中断且超时未返回回执，费用状态未知，已锁定原预占待核。',
      actorId: 'system_watchdog',
      executionMode: 'byok',
      policyEpoch: 1,
      controlEpoch: 1,
    });
    this.registerReservationContext({
      reservationId: resUnknown.reservationId,
      projectId: 'proj_synth_pilot_a',
      accountId: 'acct_byok_pilot_a',
      branchId: 'branch_quote_verify',
      operationId: resUnknown.operationId,
      workItemId: 'wi_alpha_001',
      botName: '汇总统筹主助手',
    });

    // 5. Project B settled leaf (for cross-project RBAC isolation tests)
    const resProjB = this.ledger.reserve({
      reservationId: 'res_synth_proj_b_01',
      accountId: 'acct_byok_pilot_b',
      tenantId,
      operationId: 'op_synth_proj_b_01',
      leafOperationId: 'leaf_synth_proj_b_01',
      amountMicros: 6_000_000,
      branchId: 'branch_b_main',
    });
    this.ledger.settle({
      reservationId: resProjB.reservationId,
      actualCostMicros: 5_500_000,
      providerReceiptRef: 'rcpt_byok_b_001',
    });
    this.registerReservationContext({
      reservationId: resProjB.reservationId,
      projectId: 'proj_synth_pilot_b',
      accountId: 'acct_byok_pilot_b',
      branchId: 'branch_b_main',
      operationId: resProjB.operationId,
      workItemId: 'wi_beta_002',
      botName: '项目乙专员 Bot',
    });

    // 6. Seed leaf metering events matching US-105 + US-067 + C02
    const seedEvents: LeafMeteringEventInput[] = [
      {
        leafRequestId: 'leaf_req_alpha_research_01',
        operationId: 'op_synth_research_01',
        reservationId: 'res_synth_research_01',
        tenantId,
        projectId: 'proj_synth_pilot_a',
        projectName: '项目甲 · 商机试点',
        workItemId: 'wi_alpha_001',
        workItemTitle: '商机 A 报价冲突核证与一页纸准备',
        branchId: 'branch_research',
        conversationId: 'conv_alpha_main',
        conversationTitle: '商机 A 核证主会话',
        answerId: 'ans_alpha_turn_1',
        answerLabel: '第 1 轮 · 证据抽取与缺口核对',
        turnIndex: 1,
        botId: 'bot_opp_verify',
        botName: '商机查证 Bot',
        runId: 'run_alpha_001',
        actorId: 'approver_a',
        connectionId: 'conn_byok_gemini_cn',
        executionPath: 'byok',
        channelSource: 'byok_api',
        accountId: 'acct_byok_pilot_a',
        accountKind: 'byok_enterprise',
        requestedModel: 'gemini-2.5-pro',
        actualModel: 'gemini-2.5-pro-202612',
        approvedModelBinding: 'gemini-2.5-pro-202612',
        stopReason: 'end_turn',
        outcomeStatus: 'completed',
        billingBasis: 'currency_api',
        currency: 'CNY',
        costStatus: 'settled',
        settledCostMicros: 2_000_000,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
        inputTokens: 12_400,
        outputTokens: 2_600,
        cachedInputTokens: 4_200,
        reasoningTokens: 800,
        toolCallCount: 2,
        durationMs: 4_800,
        createdAt: '2026-12-27T10:05:00.000Z',
        updatedAt: '2026-12-27T10:05:05.000Z',
      },
      {
        leafRequestId: 'leaf_req_alpha_review_01',
        operationId: 'op_synth_review_01',
        reservationId: 'res_synth_review_01',
        tenantId,
        projectId: 'proj_synth_pilot_a',
        projectName: '项目甲 · 商机试点',
        workItemId: 'wi_alpha_001',
        workItemTitle: '商机 A 报价冲突核证与一页纸准备',
        branchId: 'branch_review_1',
        conversationId: 'conv_alpha_main',
        conversationTitle: '商机 A 核证主会话',
        answerId: 'ans_alpha_turn_2',
        answerLabel: '第 2 轮 · 独立盲审与条款校验',
        turnIndex: 2,
        botId: 'bot_blind_review',
        botName: '独立盲审 Bot',
        runId: 'run_alpha_002',
        actorId: 'reviewer_b',
        connectionId: 'conn_byok_gemini_cn',
        executionPath: 'byok',
        channelSource: 'byok_api',
        accountId: 'acct_byok_pilot_a',
        accountKind: 'byok_enterprise',
        requestedModel: 'gemini-2.5-pro',
        actualModel: 'gemini-2.5-pro-202612',
        approvedModelBinding: 'gemini-2.5-pro-202612',
        stopReason: 'end_turn',
        outcomeStatus: 'completed',
        billingBasis: 'currency_api',
        currency: 'CNY',
        costStatus: 'settled',
        settledCostMicros: 3_000_000,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
        inputTokens: 18_000,
        outputTokens: 4_100,
        cachedInputTokens: 6_000,
        reasoningTokens: 1_200,
        toolCallCount: 1,
        durationMs: 6_200,
        createdAt: '2026-12-27T10:15:00.000Z',
        updatedAt: '2026-12-27T10:15:07.000Z',
      },
      {
        leafRequestId: 'leaf_req_alpha_byos_agy_01',
        operationId: 'op_synth_byos_agy_01',
        reservationId: null,
        tenantId,
        projectId: 'proj_synth_pilot_a',
        projectName: '项目甲 · 商机试点',
        workItemId: 'wi_alpha_001',
        workItemTitle: '商机 A 报价冲突核证与一页纸准备',
        branchId: 'branch_review_2',
        conversationId: 'conv_alpha_main',
        conversationTitle: '商机 A 核证主会话',
        answerId: 'ans_alpha_turn_2',
        answerLabel: '第 2 轮 · 独立盲审与条款校验',
        turnIndex: 2,
        botId: 'bot_blind_review',
        botName: '独立盲审 Bot',
        runId: 'run_alpha_003',
        actorId: 'approver_a',
        connectionId: 'conn_byos_agy_local',
        executionPath: 'byos_internal_self_use',
        channelSource: 'byos_agy',
        accountId: 'acct_byos_internal',
        accountKind: 'byos_internal_self_use',
        byosClient: 'agy',
        requestedModel: 'agy-native-pro',
        actualModel: null,
        approvedModelBinding: null,
        stopReason: 'end_turn',
        outcomeStatus: 'completed',
        billingBasis: 'subscription_quota',
        currency: null,
        costStatus: 'subscription_quota_only',
        settledCostMicros: null,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
        inputTokens: null,
        outputTokens: null,
        toolCallCount: 1,
        durationMs: 5_400,
        subscriptionQuotaSnapshot: {
          eligible: true,
          eligibilityVerified: true,
          remainingQuotaLabel: null,
          quotaSourceStatus: 'unavailable_unknown',
          updatedAt: '2026-12-27T10:20:00.000Z',
        },
        createdAt: '2026-12-27T10:20:00.000Z',
        updatedAt: '2026-12-27T10:20:06.000Z',
      },
      {
        leafRequestId: 'leaf_req_alpha_byos_codex_01',
        operationId: 'op_synth_byos_codex_01',
        reservationId: null,
        tenantId,
        projectId: 'proj_synth_pilot_a',
        projectName: '项目甲 · 商机试点',
        workItemId: 'wi_alpha_001',
        workItemTitle: '商机 A 报价冲突核证与一页纸准备',
        branchId: 'branch_review_codex',
        conversationId: 'conv_alpha_main',
        conversationTitle: '商机 A 核证主会话',
        answerId: 'ans_alpha_turn_2',
        answerLabel: '第 2 轮 · 独立盲审与条款校验',
        turnIndex: 2,
        botId: 'bot_assistant_main',
        botName: '汇总统筹主助手',
        runId: 'run_alpha_004',
        actorId: 'approver_a',
        connectionId: 'conn_byos_codex_local',
        executionPath: 'byos_internal_self_use',
        channelSource: 'byos_codex',
        accountId: 'acct_byos_internal',
        accountKind: 'byos_internal_self_use',
        byosClient: 'codex',
        requestedModel: 'codex-native-default',
        actualModel: null,
        approvedModelBinding: null,
        stopReason: 'end_turn',
        outcomeStatus: 'completed',
        billingBasis: 'subscription_quota',
        currency: null,
        costStatus: 'subscription_quota_only',
        settledCostMicros: null,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
        inputTokens: null,
        outputTokens: null,
        toolCallCount: 0,
        durationMs: 4_100,
        subscriptionQuotaSnapshot: {
          eligible: true,
          eligibilityVerified: true,
          remainingQuotaLabel: '高优先级窗口剩余 74%',
          quotaSourceStatus: 'known',
          updatedAt: '2026-12-27T10:22:00.000Z',
        },
        createdAt: '2026-12-27T10:22:00.000Z',
        updatedAt: '2026-12-27T10:22:05.000Z',
      },
      {
        leafRequestId: 'leaf_req_alpha_n1x_local_01',
        operationId: 'op_synth_n1x_local_01',
        reservationId: null,
        tenantId,
        projectId: 'proj_synth_pilot_a',
        projectName: '项目甲 · 商机试点',
        workItemId: 'wi_alpha_001',
        workItemTitle: '商机 A 报价冲突核证与一页纸准备',
        branchId: 'branch_review_3',
        conversationId: 'conv_alpha_main',
        conversationTitle: '商机 A 核证主会话',
        answerId: 'ans_alpha_turn_3',
        answerLabel: '第 3 轮 · 本地私有化复核',
        turnIndex: 3,
        botId: 'bot_local_n1x',
        botName: '私有化复核 Bot',
        runId: 'run_alpha_005',
        actorId: 'reviewer_b',
        connectionId: 'conn_n1x_vllm_lan',
        executionPath: 'n1x_vllm',
        channelSource: 'n1x_vllm',
        accountId: 'acct_n1x_local',
        accountKind: 'n1x_local_compute',
        requestedModel: 'qwen3-32b-instruct-awq',
        actualModel: 'qwen3-32b-instruct-awq',
        approvedModelBinding: 'qwen3-32b-instruct-awq',
        stopReason: 'end_turn',
        outcomeStatus: 'completed',
        billingBasis: 'local_compute_time',
        currency: null,
        costStatus: 'local_compute_only',
        settledCostMicros: null,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
        inputTokens: 9_600,
        outputTokens: 2_100,
        toolCallCount: 0,
        durationMs: 20_000,
        computeUnitLabel: 'N1X 本地 GPU 算力 20.0 秒（非免费）',
        createdAt: '2026-12-27T10:25:00.000Z',
        updatedAt: '2026-12-27T10:25:20.000Z',
      },
      {
        leafRequestId: 'leaf_req_alpha_c02_pending_01',
        operationId: 'op_c02_remote_timeout_001',
        reservationId: 'res_c02_pending_001',
        tenantId,
        projectId: 'proj_synth_pilot_a',
        projectName: '项目甲 · 商机试点',
        workItemId: 'wi_alpha_001',
        workItemTitle: '商机 A 报价冲突核证与一页纸准备',
        branchId: 'branch_quote_verify',
        conversationId: 'conv_alpha_main',
        conversationTitle: '商机 A 核证主会话',
        answerId: 'ans_alpha_turn_4',
        answerLabel: '第 4 轮 · 汇总定稿（远端回执待核）',
        turnIndex: 4,
        botId: 'bot_assistant_main',
        botName: '汇总统筹主助手',
        runId: 'run_alpha_006',
        actorId: 'approver_a',
        connectionId: 'conn_byok_gemini_cn',
        executionPath: 'byok',
        channelSource: 'byok_api',
        accountId: 'acct_byok_pilot_a',
        accountKind: 'byok_enterprise',
        requestedModel: 'gemini-2.5-pro',
        actualModel: null,
        approvedModelBinding: 'gemini-2.5-pro-202612',
        stopReason: 'timeout_unknown',
        outcomeStatus: 'pending_unknown',
        billingBasis: 'currency_api',
        currency: 'CNY',
        costStatus: 'pending_remote_unknown',
        settledCostMicros: null,
        heldReservationMicros: 4_000_000,
        unknownCostUpperBoundMicros: 4_600_000,
        inputTokens: null,
        outputTokens: null,
        toolCallCount: 1,
        durationMs: 30_000,
        createdAt: '2026-12-27T10:35:00.000Z',
        updatedAt: '2026-12-27T10:35:30.000Z',
      },
      {
        leafRequestId: 'leaf_req_beta_isolated_01',
        operationId: 'op_synth_proj_b_01',
        reservationId: 'res_synth_proj_b_01',
        tenantId,
        projectId: 'proj_synth_pilot_b',
        projectName: '项目乙 · 隔离仓配试点',
        workItemId: 'wi_beta_002',
        workItemTitle: '项目乙库存核对专项',
        branchId: 'branch_b_main',
        conversationId: 'conv_beta_main',
        conversationTitle: '项目乙隔离会话',
        answerId: 'ans_beta_turn_1',
        answerLabel: '第 1 轮 · 项目乙仓配核对',
        turnIndex: 1,
        botId: 'bot_proj_b_ops',
        botName: '项目乙专员 Bot',
        runId: 'run_beta_001',
        actorId: 'unauthorized_c',
        connectionId: 'conn_byok_gemini_cn',
        executionPath: 'byok',
        channelSource: 'byok_api',
        accountId: 'acct_byok_pilot_b',
        accountKind: 'byok_enterprise',
        requestedModel: 'gemini-2.5-pro',
        actualModel: 'gemini-2.5-pro-202612',
        approvedModelBinding: 'gemini-2.5-pro-202612',
        stopReason: 'end_turn',
        outcomeStatus: 'completed',
        billingBasis: 'currency_api',
        currency: 'CNY',
        costStatus: 'settled',
        settledCostMicros: 5_500_000,
        heldReservationMicros: 0,
        unknownCostUpperBoundMicros: 0,
        inputTokens: 21_000,
        outputTokens: 4_800,
        cachedInputTokens: 5_000,
        toolCallCount: 3,
        durationMs: 7_400,
        createdAt: '2026-12-27T10:40:00.000Z',
        updatedAt: '2026-12-27T10:40:08.000Z',
      },
    ];

    for (const ev of seedEvents) {
      this.rollup.recordLeafEvent(ev);
    }
  }
}

const globalForMetering = globalThis as unknown as {
  __opcorbitMeteringRuntime?: MeteringRuntimeService;
};

export function getMeteringRuntime(): MeteringRuntimeService {
  if (!globalForMetering.__opcorbitMeteringRuntime) {
    globalForMetering.__opcorbitMeteringRuntime = new MeteringRuntimeService();
  }
  return globalForMetering.__opcorbitMeteringRuntime;
}

export function resetMeteringRuntime(options?: {
  seedSyntheticDemo?: boolean;
  nowMs?: () => number;
}): MeteringRuntimeService {
  const next = new MeteringRuntimeService(options);
  globalForMetering.__opcorbitMeteringRuntime = next;
  return next;
}

export { MeteringLedgerError };
