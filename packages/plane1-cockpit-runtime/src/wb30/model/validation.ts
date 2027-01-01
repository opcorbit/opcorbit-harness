/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Strict zero-prototype-pollution runtime validators for OOH-WB1230-BE-B3 Model slice.
 */

import {
  wb30Err,
  wb30Ok,
  type PatchBotModelCmd,
  type Wb30Cmd,
  type Wb30ExecutionChannel,
  type Wb30Result,
  type Wb30Space,
} from '../core/contracts.ts';
import {
  assertNoForbiddenKeys,
  isValidWb30Identifier,
  parseCmd,
  parsePositiveIsoDate,
  parseSpace,
} from '../core/schema.ts';
import {
  ALLOWED_UNAVAILABLE_POLICIES,
  MODEL_CONNECTION_STATUSES,
  MODEL_EXECUTION_CHANNELS,
  type ModelConnectionStatus,
  type ModelUnavailablePolicyId,
  type ReconcileLateReceiptCmd,
  type RecordUsageFromRunCmd,
  type ReleaseBudgetCmd,
  type ReserveBudgetCmd,
  type RunSnapshotLifecycleState,
  type SettleBudgetCmd,
} from './types.ts';

const CURRENCY_RE = /^[A-Z]{3,8}$/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

const CONNECTION_STATUS_SET: ReadonlySet<string> = new Set(
  MODEL_CONNECTION_STATUSES,
);
const EXECUTION_CHANNEL_SET: ReadonlySet<string> = new Set(
  MODEL_EXECUTION_CHANNELS,
);
const ALLOWED_POLICY_SET: ReadonlySet<string> = new Set(
  ALLOWED_UNAVAILABLE_POLICIES,
);
const RUN_STATE_SET: ReadonlySet<string> = new Set<RunSnapshotLifecycleState>([
  'active',
  'completed',
  'stopped',
  'failed',
]);

const PATCH_MODEL_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'expectedModelRevision',
  'defaultModelId',
  'connectionId',
  'budgetCents',
  'currency',
  'billingOwner',
  'unavailablePolicyId',
]);

const RESERVE_BUDGET_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'runId',
  'requestId',
  'estimatedCostCents',
  'currency',
  'actualExecutionChannel',
  'actualModelVersion',
  'billingOwner',
  'conversationId',
]);

const SETTLE_BUDGET_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'runId',
  'requestId',
  'settlementReceiptId',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cachedInputTokens',
  'actualModelVersion',
  'actualCostCents',
  'currency',
  'conversationId',
  'runState',
  'recordedAt',
]);

const RELEASE_BUDGET_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'runId',
  'requestId',
  'reason',
  'runState',
]);

const RECORD_USAGE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'runId',
  'requestId',
  'receiptId',
  'conversationId',
  'modelRevisionSnapshot',
  'configuredModelId',
  'actualExecutionChannel',
  'actualModelVersion',
  'connectionId',
  'billingOwner',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cachedInputTokens',
  'costCents',
  'currency',
  'recordedAt',
  'runState',
]);

const RECONCILE_LATE_RECEIPT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'botId',
  'runId',
  'requestId',
  'receiptId',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'costCents',
  'currency',
]);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function validateAllowedOwnKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): Wb30Result<void> {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains unexpected key "${key}".`,
      );
    }
  }
  return wb30Ok(undefined);
}

function extractBaseCmd(obj: Record<string, unknown>): Wb30Result<Wb30Cmd> {
  return parseCmd({
    operationId: readOwn(obj, 'operationId'),
    space: readOwn(obj, 'space'),
    expectedRevision: readOwn(obj, 'expectedRevision'),
    expectedPolicyEpoch: readOwn(obj, 'expectedPolicyEpoch'),
  });
}

export function isValidConnectionStatus(
  value: unknown,
): value is ModelConnectionStatus {
  return typeof value === 'string' && CONNECTION_STATUS_SET.has(value);
}

export function isValidExecutionChannel(
  value: unknown,
): value is Wb30ExecutionChannel {
  return typeof value === 'string' && EXECUTION_CHANNEL_SET.has(value);
}

export function isValidCurrencyCode(value: unknown): value is string {
  return typeof value === 'string' && CURRENCY_RE.test(value);
}

export function isAllowedUnavailablePolicyId(
  value: unknown,
): value is ModelUnavailablePolicyId {
  return typeof value === 'string' && ALLOWED_POLICY_SET.has(value);
}

export function parseNullableNonNegativeInt(
  value: unknown,
  fieldName: string,
  operationId?: string,
): Wb30Result<number | null> {
  if (value === null) {
    return wb30Ok(null);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${fieldName} must be null or a non-negative safe integer.`,
      operationId ? { operationId } : undefined,
    );
  }
  return wb30Ok(value);
}

export function parseOptionalNullableNonNegativeInt(
  obj: Record<string, unknown>,
  fieldName: string,
  operationId?: string,
): Wb30Result<number | null | undefined> {
  if (!Object.hasOwn(obj, fieldName)) {
    return wb30Ok(undefined);
  }
  const raw = obj[fieldName];
  if (raw === undefined) {
    return wb30Ok(undefined);
  }
  return parseNullableNonNegativeInt(raw, fieldName, operationId);
}

export function parseNonNegativeInt(
  value: unknown,
  fieldName: string,
  operationId?: string,
): Wb30Result<number> {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${fieldName} must be a non-negative safe integer.`,
      operationId ? { operationId } : undefined,
    );
  }
  return wb30Ok(value);
}

export function parseIsoTimestamp(
  value: unknown,
  fieldName: string,
  operationId?: string,
): Wb30Result<string> {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_RE.test(value)) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${fieldName} must be a strict ISO-8601 timestamp.`,
      operationId ? { operationId } : undefined,
    );
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${fieldName} is not a valid calendar timestamp.`,
      operationId ? { operationId } : undefined,
    );
  }
  return wb30Ok(value);
}

export function sameWb30Space(a: Wb30Space, b: Wb30Space): boolean {
  return a.kind === 'personal'
    ? b.kind === 'personal'
    : b.kind === 'project' && a.projectId === b.projectId;
}

export function wb30SpaceKey(space: Wb30Space): string {
  return space.kind === 'personal' ? 'personal' : `project:${space.projectId}`;
}

export function parseSpaceFromQuery(
  query: Readonly<Record<string, string>>,
): Wb30Result<Wb30Space | null> {
  const spaceKind = Object.hasOwn(query, 'space') ? query.space : undefined;
  const projectId = Object.hasOwn(query, 'projectId') ? query.projectId : undefined;

  if (spaceKind === undefined) {
    if (projectId !== undefined) {
      return wb30Err(
        'VALIDATION_ERROR',
        'projectId cannot be specified without space="project".',
      );
    }
    return wb30Ok(null);
  }

  if (spaceKind === 'personal') {
    if (projectId !== undefined) {
      return wb30Err(
        'VALIDATION_ERROR',
        'space="personal" must not specify projectId.',
      );
    }
    return parseSpace({ kind: 'personal' });
  }

  if (spaceKind === 'project') {
    return parseSpace({ kind: 'project', projectId });
  }

  return wb30Err(
    'VALIDATION_ERROR',
    'Query parameter "space" must be either "personal" or "project".',
  );
}

export type ParsedUsageTimeRange = Readonly<{
  from: string;
  to: string;
  fromMs: number;
  toMs: number;
}>;

/**
 * Parses `from` and `to` query parameters for `GET /bots/:id/usage`.
 * Supports strict `YYYY-MM-DD` (interpreted in Asia/Shanghai `+08:00` day boundaries)
 * or strict ISO-8601 timestamps. Rejects invalid dates or `from > to`.
 */
export function parseUsageTimeRange(
  fromRaw: unknown,
  toRaw: unknown,
): Wb30Result<ParsedUsageTimeRange> {
  if (typeof fromRaw !== 'string' || typeof toRaw !== 'string') {
    return wb30Err(
      'VALIDATION_ERROR',
      'Both "from" and "to" query parameters are required.',
    );
  }

  const fromBound = parseRangeBound(fromRaw, 'start');
  if (!fromBound.ok) return fromBound;

  const toBound = parseRangeBound(toRaw, 'end');
  if (!toBound.ok) return toBound;

  if (fromBound.data.ms > toBound.data.ms) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Query parameter "from" must be less than or equal to "to".',
    );
  }

  return wb30Ok(
    Object.freeze({
      from: fromRaw,
      to: toRaw,
      fromMs: fromBound.data.ms,
      toMs: toBound.data.ms,
    }),
  );
}

function parseRangeBound(
  raw: string,
  edge: 'start' | 'end',
): Wb30Result<Readonly<{ ms: number }>> {
  const isoDay = parsePositiveIsoDate(raw);
  if (isoDay.ok) {
    const suffix =
      edge === 'start' ? 'T00:00:00.000+08:00' : 'T23:59:59.999+08:00';
    const ms = Date.parse(`${raw}${suffix}`);
    if (!Number.isFinite(ms)) {
      return wb30Err('VALIDATION_ERROR', `Invalid calendar date "${raw}".`);
    }
    return wb30Ok(Object.freeze({ ms }));
  }

  const ts = parseIsoTimestamp(raw, edge === 'start' ? 'from' : 'to');
  if (!ts.ok) {
    return wb30Err(
      'VALIDATION_ERROR',
      `"${edge === 'start' ? 'from' : 'to'}" must be YYYY-MM-DD or strict ISO-8601 timestamp.`,
    );
  }
  return wb30Ok(Object.freeze({ ms: Date.parse(ts.data) }));
}

export function parsePatchBotModelCmd(
  input: unknown,
): Wb30Result<PatchBotModelCmd> {
  const guard = assertNoForbiddenKeys(input, 'patchBotModel');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'Request body must be a plain object.');
  }

  const keyCheck = validateAllowedOwnKeys(
    input,
    PATCH_MODEL_ALLOWED_KEYS,
    'patchBotModel',
  );
  if (!keyCheck.ok) return keyCheck;

  const baseCmdRes = extractBaseCmd(input);
  if (!baseCmdRes.ok) return baseCmdRes;
  const baseCmd = baseCmdRes.data;

  const botId = readOwn(input, 'botId');
  if (!isValidWb30Identifier(botId)) {
    return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
      operationId: baseCmd.operationId,
    });
  }

  const expectedModelRevision = readOwn(input, 'expectedModelRevision');
  if (!isValidWb30Identifier(expectedModelRevision)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'expectedModelRevision must be a valid revision identifier.',
      { operationId: baseCmd.operationId },
    );
  }

  if (
    baseCmd.expectedRevision !== null &&
    baseCmd.expectedRevision !== expectedModelRevision
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'expectedRevision must be null or match expectedModelRevision.',
      { operationId: baseCmd.operationId },
    );
  }

  const defaultModelId = readOwn(input, 'defaultModelId');
  if (!isValidWb30Identifier(defaultModelId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'defaultModelId must be a valid identifier.',
      { operationId: baseCmd.operationId },
    );
  }

  const connectionId = readOwn(input, 'connectionId');
  if (!isValidWb30Identifier(connectionId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'connectionId must be a valid identifier.',
      { operationId: baseCmd.operationId },
    );
  }

  if (!Object.hasOwn(input, 'budgetCents')) {
    return wb30Err(
      'VALIDATION_ERROR',
      'budgetCents must be explicitly provided (integer >= 0 or null).',
      { operationId: baseCmd.operationId },
    );
  }
  const budgetRes = parseNullableNonNegativeInt(
    readOwn(input, 'budgetCents'),
    'budgetCents',
    baseCmd.operationId,
  );
  if (!budgetRes.ok) return budgetRes;

  const currency = readOwn(input, 'currency');
  if (!isValidCurrencyCode(currency)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'currency must be an uppercase 3-8 character ISO currency code (e.g. "CNY", "USD").',
      { operationId: baseCmd.operationId },
    );
  }

  const billingOwner = readOwn(input, 'billingOwner');
  if (!isValidWb30Identifier(billingOwner)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'billingOwner must be a valid identifier.',
      { operationId: baseCmd.operationId },
    );
  }

  const unavailablePolicyId = readOwn(input, 'unavailablePolicyId');
  if (!isValidWb30Identifier(unavailablePolicyId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'unavailablePolicyId must be a valid identifier.',
      { operationId: baseCmd.operationId },
    );
  }

  return wb30Ok(
    Object.freeze({
      ...baseCmd,
      botId,
      expectedModelRevision,
      defaultModelId,
      connectionId,
      budgetCents: budgetRes.data,
      currency,
      billingOwner,
      unavailablePolicyId,
    }),
  );
}

export function parseReserveBudgetCmd(
  input: unknown,
): Wb30Result<ReserveBudgetCmd> {
  const guard = assertNoForbiddenKeys(input, 'reserveBudget');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'ReserveBudgetCmd must be a plain object.');
  }
  const keyCheck = validateAllowedOwnKeys(
    input,
    RESERVE_BUDGET_ALLOWED_KEYS,
    'reserveBudget',
  );
  if (!keyCheck.ok) return keyCheck;

  const baseCmdRes = extractBaseCmd(input);
  if (!baseCmdRes.ok) return baseCmdRes;
  const baseCmd = baseCmdRes.data;

  const botId = readOwn(input, 'botId');
  const runId = readOwn(input, 'runId');
  const requestId = readOwn(input, 'requestId');
  if (!isValidWb30Identifier(botId)) {
    return wb30Err('VALIDATION_ERROR', 'botId must be a valid identifier.', {
      operationId: baseCmd.operationId,
    });
  }
  if (!isValidWb30Identifier(runId)) {
    return wb30Err('VALIDATION_ERROR', 'runId must be a valid identifier.', {
      operationId: baseCmd.operationId,
    });
  }
  if (!isValidWb30Identifier(requestId)) {
    return wb30Err('VALIDATION_ERROR', 'requestId must be a valid identifier.', {
      operationId: baseCmd.operationId,
    });
  }

  const estimatedRes = parseNonNegativeInt(
    readOwn(input, 'estimatedCostCents'),
    'estimatedCostCents',
    baseCmd.operationId,
  );
  if (!estimatedRes.ok) return estimatedRes;

  const currency = readOwn(input, 'currency');
  if (!isValidCurrencyCode(currency)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'currency must be an uppercase 3-8 character currency code.',
      { operationId: baseCmd.operationId },
    );
  }

  const channel = readOwn(input, 'actualExecutionChannel');
  if (!isValidExecutionChannel(channel)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actualExecutionChannel must be one of offline-stub, byok, n1x_vllm, byos_internal_self_use.',
      { operationId: baseCmd.operationId },
    );
  }

  const actualModelVersion = readOwn(input, 'actualModelVersion');
  if (!isValidWb30Identifier(actualModelVersion)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actualModelVersion must be a valid identifier.',
      { operationId: baseCmd.operationId },
    );
  }

  const rawOwner = readOwn(input, 'billingOwner');
  let billingOwner: string | undefined;
  if (rawOwner !== undefined) {
    if (!isValidWb30Identifier(rawOwner)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'billingOwner must be a valid identifier when provided.',
        { operationId: baseCmd.operationId },
      );
    }
    billingOwner = rawOwner;
  }

  const rawConvId = readOwn(input, 'conversationId');
  let conversationId: string | null | undefined;
  if (rawConvId !== undefined) {
    if (rawConvId !== null && !isValidWb30Identifier(rawConvId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'conversationId must be null or a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }
    conversationId = rawConvId;
  }

  return wb30Ok(
    Object.freeze({
      ...baseCmd,
      botId,
      runId,
      requestId,
      estimatedCostCents: estimatedRes.data,
      currency,
      actualExecutionChannel: channel,
      actualModelVersion,
      ...(billingOwner !== undefined ? { billingOwner } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
    }),
  );
}

export function parseSettleBudgetCmd(
  input: unknown,
): Wb30Result<SettleBudgetCmd> {
  const guard = assertNoForbiddenKeys(input, 'settleBudget');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'SettleBudgetCmd must be a plain object.');
  }
  const keyCheck = validateAllowedOwnKeys(
    input,
    SETTLE_BUDGET_ALLOWED_KEYS,
    'settleBudget',
  );
  if (!keyCheck.ok) return keyCheck;

  const baseCmdRes = extractBaseCmd(input);
  if (!baseCmdRes.ok) return baseCmdRes;
  const baseCmd = baseCmdRes.data;

  const botId = readOwn(input, 'botId');
  const runId = readOwn(input, 'runId');
  const requestId = readOwn(input, 'requestId');
  const settlementReceiptId = readOwn(input, 'settlementReceiptId');
  if (
    !isValidWb30Identifier(botId) ||
    !isValidWb30Identifier(runId) ||
    !isValidWb30Identifier(requestId) ||
    !isValidWb30Identifier(settlementReceiptId)
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'botId, runId, requestId, and settlementReceiptId must be valid identifiers.',
      { operationId: baseCmd.operationId },
    );
  }

  const inputTokensRes = parseNullableNonNegativeInt(
    readOwn(input, 'inputTokens'),
    'inputTokens',
    baseCmd.operationId,
  );
  if (!inputTokensRes.ok) return inputTokensRes;

  const outputTokensRes = parseNullableNonNegativeInt(
    readOwn(input, 'outputTokens'),
    'outputTokens',
    baseCmd.operationId,
  );
  if (!outputTokensRes.ok) return outputTokensRes;

  const totalTokensRes = parseNullableNonNegativeInt(
    readOwn(input, 'totalTokens'),
    'totalTokens',
    baseCmd.operationId,
  );
  if (!totalTokensRes.ok) return totalTokensRes;

  const cachedInputTokensRes = parseOptionalNullableNonNegativeInt(
    input,
    'cachedInputTokens',
    baseCmd.operationId,
  );
  if (!cachedInputTokensRes.ok) return cachedInputTokensRes;

  const rawActualModelVersion = readOwn(input, 'actualModelVersion');
  let actualModelVersion: string | undefined;
  if (rawActualModelVersion !== undefined) {
    if (!isValidWb30Identifier(rawActualModelVersion)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'actualModelVersion must be a valid identifier when provided.',
        { operationId: baseCmd.operationId },
      );
    }
    actualModelVersion = rawActualModelVersion;
  }

  const costRes = parseNullableNonNegativeInt(
    readOwn(input, 'actualCostCents'),
    'actualCostCents',
    baseCmd.operationId,
  );
  if (!costRes.ok) return costRes;

  const rawCurrency = readOwn(input, 'currency');
  let currency: string | null = null;
  if (rawCurrency !== null) {
    if (!isValidCurrencyCode(rawCurrency)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'currency must be null or an uppercase 3-8 character currency code.',
        { operationId: baseCmd.operationId },
      );
    }
    currency = rawCurrency;
  }
  if (costRes.data !== null && currency === null) {
    return wb30Err(
      'VALIDATION_ERROR',
      'currency is required when actualCostCents is non-null.',
      { operationId: baseCmd.operationId },
    );
  }

  const rawConvId = readOwn(input, 'conversationId');
  let conversationId: string | null | undefined;
  if (rawConvId !== undefined) {
    if (rawConvId !== null && !isValidWb30Identifier(rawConvId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'conversationId must be null or a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }
    conversationId = rawConvId;
  }

  const rawRunState = readOwn(input, 'runState');
  let runState: Exclude<RunSnapshotLifecycleState, 'active'> | undefined;
  if (rawRunState !== undefined) {
    if (
      rawRunState !== 'completed' &&
      rawRunState !== 'stopped' &&
      rawRunState !== 'failed'
    ) {
      return wb30Err(
        'VALIDATION_ERROR',
        'runState must be "completed", "stopped", or "failed".',
        { operationId: baseCmd.operationId },
      );
    }
    runState = rawRunState;
  }

  const rawRecordedAt = readOwn(input, 'recordedAt');
  let recordedAt: string | undefined;
  if (rawRecordedAt !== undefined) {
    const tsRes = parseIsoTimestamp(rawRecordedAt, 'recordedAt', baseCmd.operationId);
    if (!tsRes.ok) return tsRes;
    recordedAt = tsRes.data;
  }

  return wb30Ok(
    Object.freeze({
      ...baseCmd,
      botId,
      runId,
      requestId,
      settlementReceiptId,
      inputTokens: inputTokensRes.data,
      outputTokens: outputTokensRes.data,
      totalTokens: totalTokensRes.data,
      ...(cachedInputTokensRes.data !== undefined
        ? { cachedInputTokens: cachedInputTokensRes.data }
        : {}),
      ...(actualModelVersion !== undefined ? { actualModelVersion } : {}),
      actualCostCents: costRes.data,
      currency,
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(runState !== undefined ? { runState } : {}),
      ...(recordedAt !== undefined ? { recordedAt } : {}),
    }),
  );
}

export function parseReleaseBudgetCmd(
  input: unknown,
): Wb30Result<ReleaseBudgetCmd> {
  const guard = assertNoForbiddenKeys(input, 'releaseBudget');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'ReleaseBudgetCmd must be a plain object.');
  }
  const keyCheck = validateAllowedOwnKeys(
    input,
    RELEASE_BUDGET_ALLOWED_KEYS,
    'releaseBudget',
  );
  if (!keyCheck.ok) return keyCheck;

  const baseCmdRes = extractBaseCmd(input);
  if (!baseCmdRes.ok) return baseCmdRes;
  const baseCmd = baseCmdRes.data;

  const botId = readOwn(input, 'botId');
  const runId = readOwn(input, 'runId');
  const requestId = readOwn(input, 'requestId');
  if (
    !isValidWb30Identifier(botId) ||
    !isValidWb30Identifier(runId) ||
    !isValidWb30Identifier(requestId)
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'botId, runId, and requestId must be valid identifiers.',
      { operationId: baseCmd.operationId },
    );
  }

  const rawReason = readOwn(input, 'reason');
  if (
    typeof rawReason !== 'string' ||
    rawReason.trim().length === 0 ||
    rawReason.length > 512
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'reason must be a non-empty string up to 512 characters.',
      { operationId: baseCmd.operationId },
    );
  }

  const rawRunState = readOwn(input, 'runState');
  let runState: 'stopped' | 'failed' | undefined;
  if (rawRunState !== undefined) {
    if (rawRunState !== 'stopped' && rawRunState !== 'failed') {
      return wb30Err(
        'VALIDATION_ERROR',
        'runState must be "stopped" or "failed".',
        { operationId: baseCmd.operationId },
      );
    }
    runState = rawRunState;
  }

  return wb30Ok(
    Object.freeze({
      ...baseCmd,
      botId,
      runId,
      requestId,
      reason: rawReason.trim(),
      ...(runState !== undefined ? { runState } : {}),
    }),
  );
}

export function parseRecordUsageFromRunCmd(
  input: unknown,
): Wb30Result<RecordUsageFromRunCmd> {
  const guard = assertNoForbiddenKeys(input, 'recordUsageFromRun');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'RecordUsageFromRunCmd must be a plain object.',
    );
  }
  const keyCheck = validateAllowedOwnKeys(
    input,
    RECORD_USAGE_ALLOWED_KEYS,
    'recordUsageFromRun',
  );
  if (!keyCheck.ok) return keyCheck;

  const baseCmdRes = extractBaseCmd(input);
  if (!baseCmdRes.ok) return baseCmdRes;
  const baseCmd = baseCmdRes.data;

  const botId = readOwn(input, 'botId');
  const runId = readOwn(input, 'runId');
  const requestId = readOwn(input, 'requestId');
  const receiptId = readOwn(input, 'receiptId');
  const modelRevisionSnapshot = readOwn(input, 'modelRevisionSnapshot');
  const configuredModelId = readOwn(input, 'configuredModelId');
  const actualModelVersion = readOwn(input, 'actualModelVersion');
  const connectionId = readOwn(input, 'connectionId');
  const billingOwner = readOwn(input, 'billingOwner');

  if (
    !isValidWb30Identifier(botId) ||
    !isValidWb30Identifier(runId) ||
    !isValidWb30Identifier(requestId) ||
    !isValidWb30Identifier(receiptId) ||
    !isValidWb30Identifier(modelRevisionSnapshot) ||
    !isValidWb30Identifier(configuredModelId) ||
    !isValidWb30Identifier(actualModelVersion) ||
    !isValidWb30Identifier(connectionId) ||
    !isValidWb30Identifier(billingOwner)
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'All ledger identifiers (botId, runId, requestId, receiptId, modelRevisionSnapshot, configuredModelId, actualModelVersion, connectionId, billingOwner) must be valid identifiers.',
      { operationId: baseCmd.operationId },
    );
  }

  const channel = readOwn(input, 'actualExecutionChannel');
  if (!isValidExecutionChannel(channel)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'actualExecutionChannel must be a valid Wb30ExecutionChannel.',
      { operationId: baseCmd.operationId },
    );
  }

  const inputTokensRes = parseNullableNonNegativeInt(
    readOwn(input, 'inputTokens'),
    'inputTokens',
    baseCmd.operationId,
  );
  if (!inputTokensRes.ok) return inputTokensRes;

  const outputTokensRes = parseNullableNonNegativeInt(
    readOwn(input, 'outputTokens'),
    'outputTokens',
    baseCmd.operationId,
  );
  if (!outputTokensRes.ok) return outputTokensRes;

  const totalTokensRes = parseNullableNonNegativeInt(
    readOwn(input, 'totalTokens'),
    'totalTokens',
    baseCmd.operationId,
  );
  if (!totalTokensRes.ok) return totalTokensRes;

  const cachedInputTokensRes = parseOptionalNullableNonNegativeInt(
    input,
    'cachedInputTokens',
    baseCmd.operationId,
  );
  if (!cachedInputTokensRes.ok) return cachedInputTokensRes;

  const costRes = parseNullableNonNegativeInt(
    readOwn(input, 'costCents'),
    'costCents',
    baseCmd.operationId,
  );
  if (!costRes.ok) return costRes;

  const rawCurrency = readOwn(input, 'currency');
  let currency: string | null = null;
  if (rawCurrency !== null) {
    if (!isValidCurrencyCode(rawCurrency)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'currency must be null or an uppercase 3-8 character currency code.',
        { operationId: baseCmd.operationId },
      );
    }
    currency = rawCurrency;
  }
  if (costRes.data !== null && currency === null) {
    return wb30Err(
      'VALIDATION_ERROR',
      'currency is required when costCents is non-null.',
      { operationId: baseCmd.operationId },
    );
  }

  const rawConvId = readOwn(input, 'conversationId');
  let conversationId: string | null | undefined;
  if (rawConvId !== undefined) {
    if (rawConvId !== null && !isValidWb30Identifier(rawConvId)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'conversationId must be null or a valid identifier.',
        { operationId: baseCmd.operationId },
      );
    }
    conversationId = rawConvId;
  }

  const rawRecordedAt = readOwn(input, 'recordedAt');
  let recordedAt: string | undefined;
  if (rawRecordedAt !== undefined) {
    const tsRes = parseIsoTimestamp(rawRecordedAt, 'recordedAt', baseCmd.operationId);
    if (!tsRes.ok) return tsRes;
    recordedAt = tsRes.data;
  }

  const rawRunState = readOwn(input, 'runState');
  let runState: RunSnapshotLifecycleState | undefined;
  if (rawRunState !== undefined) {
    if (typeof rawRunState !== 'string' || !RUN_STATE_SET.has(rawRunState)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'runState must be active, completed, stopped, or failed.',
        { operationId: baseCmd.operationId },
      );
    }
    runState = rawRunState as RunSnapshotLifecycleState;
  }

  return wb30Ok(
    Object.freeze({
      ...baseCmd,
      botId,
      runId,
      requestId,
      receiptId,
      modelRevisionSnapshot,
      configuredModelId,
      actualExecutionChannel: channel,
      actualModelVersion,
      connectionId,
      billingOwner,
      inputTokens: inputTokensRes.data,
      outputTokens: outputTokensRes.data,
      totalTokens: totalTokensRes.data,
      ...(cachedInputTokensRes.data !== undefined
        ? { cachedInputTokens: cachedInputTokensRes.data }
        : {}),
      costCents: costRes.data,
      currency,
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(recordedAt !== undefined ? { recordedAt } : {}),
      ...(runState !== undefined ? { runState } : {}),
    }),
  );
}

export function parseReconcileLateReceiptCmd(
  input: unknown,
): Wb30Result<ReconcileLateReceiptCmd> {
  const guard = assertNoForbiddenKeys(input, 'reconcileLateReceipt');
  if (!guard.ok) return guard;
  if (!isPlainRecord(input)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'ReconcileLateReceiptCmd must be a plain object.',
    );
  }
  const keyCheck = validateAllowedOwnKeys(
    input,
    RECONCILE_LATE_RECEIPT_ALLOWED_KEYS,
    'reconcileLateReceipt',
  );
  if (!keyCheck.ok) return keyCheck;

  const baseCmdRes = extractBaseCmd(input);
  if (!baseCmdRes.ok) return baseCmdRes;
  const baseCmd = baseCmdRes.data;

  const botId = readOwn(input, 'botId');
  const runId = readOwn(input, 'runId');
  const requestId = readOwn(input, 'requestId');
  const receiptId = readOwn(input, 'receiptId');
  if (
    !isValidWb30Identifier(botId) ||
    !isValidWb30Identifier(runId) ||
    !isValidWb30Identifier(requestId) ||
    !isValidWb30Identifier(receiptId)
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'botId, runId, requestId, and receiptId must be valid identifiers.',
      { operationId: baseCmd.operationId },
    );
  }

  const inputTokensRes = parseOptionalNullableNonNegativeInt(
    input,
    'inputTokens',
    baseCmd.operationId,
  );
  if (!inputTokensRes.ok) return inputTokensRes;

  const outputTokensRes = parseOptionalNullableNonNegativeInt(
    input,
    'outputTokens',
    baseCmd.operationId,
  );
  if (!outputTokensRes.ok) return outputTokensRes;

  const totalTokensRes = parseOptionalNullableNonNegativeInt(
    input,
    'totalTokens',
    baseCmd.operationId,
  );
  if (!totalTokensRes.ok) return totalTokensRes;

  const costRes = parseNullableNonNegativeInt(
    readOwn(input, 'costCents'),
    'costCents',
    baseCmd.operationId,
  );
  if (!costRes.ok) return costRes;

  const rawCurrency = readOwn(input, 'currency');
  let currency: string | null = null;
  if (rawCurrency !== null) {
    if (!isValidCurrencyCode(rawCurrency)) {
      return wb30Err(
        'VALIDATION_ERROR',
        'currency must be null or an uppercase 3-8 character currency code.',
        { operationId: baseCmd.operationId },
      );
    }
    currency = rawCurrency;
  }
  if (costRes.data !== null && currency === null) {
    return wb30Err(
      'VALIDATION_ERROR',
      'currency is required when costCents is non-null.',
      { operationId: baseCmd.operationId },
    );
  }

  return wb30Ok(
    Object.freeze({
      ...baseCmd,
      botId,
      runId,
      requestId,
      receiptId,
      ...(inputTokensRes.data !== undefined
        ? { inputTokens: inputTokensRes.data }
        : {}),
      ...(outputTokensRes.data !== undefined
        ? { outputTokens: outputTokensRes.data }
        : {}),
      ...(totalTokensRes.data !== undefined
        ? { totalTokens: totalTokensRes.data }
        : {}),
      costCents: costRes.data,
      currency,
    }),
  );
}
