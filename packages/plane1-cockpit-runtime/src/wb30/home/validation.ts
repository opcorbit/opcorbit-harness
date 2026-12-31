/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Strict, zero-prototype-pollution input parsers for Wave A2 (HOME).
 */

import {
  WB30_DEFAULT_TIMEZONE,
  WB30_FORBIDDEN_KEYS,
  assertNoForbiddenKeys,
  isValidWb30Identifier,
  parseCmd,
  parsePositiveIsoDate,
  wb30Err,
  wb30Ok,
  type GetHomeQuery,
  type SetDecisionDeferralCmd,
  type SetTaskCompletionCmd,
  type Wb30Result,
} from '../core/index.ts';
import type {
  ReconcileDecisionOperationInput,
  RecordDecisionSubmissionCmd,
} from './types.ts';

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(WB30_FORBIDDEN_KEYS);

const HOME_QUERY_KEYS: ReadonlySet<string> = new Set(['day', 'tz']);
const TASK_COMPLETION_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'taskId',
  'done',
]);
const DECISION_DEFERRAL_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'decisionId',
  'deferred',
  'until',
]);
const DECISION_SUBMISSION_KEYS: ReadonlySet<string> = new Set([
  'operationId',
  'space',
  'expectedRevision',
  'expectedPolicyEpoch',
  'decisionId',
  'expectedDecisionVersion',
  'selectedOptionIds',
  'rejectWithError',
]);
const RECONCILE_INPUT_KEYS: ReadonlySet<string> = new Set([
  'decisionId',
  'operationId',
  'expectedDecisionVersion',
  'expectedSelectedOptionIds',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function checkAllowedOwnKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): Wb30Result<void> {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEY_SET.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains forbidden own key "${key}".`,
      );
    }
    if (!allowed.has(key)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains unexpected key "${key}".`,
      );
    }
  }
  return wb30Ok(undefined);
}

export function parseIanaTimezone(input: unknown): Wb30Result<string> {
  if (input === undefined || input === '') {
    return wb30Ok(WB30_DEFAULT_TIMEZONE);
  }
  if (typeof input !== 'string' || input.trim().length === 0 || input.length > 64) {
    return wb30Err('VALIDATION_ERROR', 'tz must be a valid IANA timezone name.');
  }
  const tz = input.trim();
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(0));
  } catch {
    return wb30Err('VALIDATION_ERROR', `Invalid IANA timezone "${tz}".`);
  }
  return wb30Ok(tz);
}

export function parseIsoDateTime(
  input: unknown,
  label: string,
): Wb30Result<string> {
  if (typeof input !== 'string' || !input.includes('T')) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label} must be an ISO-8601 date-time string.`,
    );
  }
  const ms = Date.parse(input);
  if (!Number.isFinite(ms)) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label} is not a valid ISO-8601 timestamp.`,
    );
  }
  return wb30Ok(input);
}

export function parseHomeQuery(
  input: unknown,
  defaultDayForTz: (tz: string) => string,
): Wb30Result<GetHomeQuery> {
  if (input === undefined) {
    const tz = WB30_DEFAULT_TIMEZONE;
    const day = defaultDayForTz(tz);
    const dayRes = parsePositiveIsoDate(day);
    if (!dayRes.ok) {
      return dayRes;
    }
    return wb30Ok(Object.freeze({ day: dayRes.data, tz }));
  }

  const guard = assertNoForbiddenKeys(input, 'query');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err('VALIDATION_ERROR', 'query must be a plain object.');
  }
  const keyCheck = checkAllowedOwnKeys(input, HOME_QUERY_KEYS, 'query');
  if (!keyCheck.ok) {
    return keyCheck;
  }

  const tzRes = parseIanaTimezone(readOwn(input, 'tz'));
  if (!tzRes.ok) {
    return tzRes;
  }

  const rawDay = readOwn(input, 'day');
  const dayRes =
    rawDay === undefined || rawDay === ''
      ? parsePositiveIsoDate(defaultDayForTz(tzRes.data))
      : parsePositiveIsoDate(rawDay);
  if (!dayRes.ok) {
    return dayRes;
  }

  return wb30Ok(Object.freeze({ day: dayRes.data, tz: tzRes.data }));
}

export function parseSetTaskCompletionInput(
  input: unknown,
  pathTaskId?: string,
): Wb30Result<SetTaskCompletionCmd> {
  const guard = assertNoForbiddenKeys(input, 'setTaskCompletion');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Task completion payload must be a plain object.',
    );
  }
  const keyCheck = checkAllowedOwnKeys(
    input,
    TASK_COMPLETION_KEYS,
    'setTaskCompletion',
  );
  if (!keyCheck.ok) {
    return keyCheck;
  }

  const cmdRes = parseCmd(
    {
      operationId: readOwn(input, 'operationId'),
      space: readOwn(input, 'space'),
      expectedRevision: Object.hasOwn(input, 'expectedRevision')
        ? readOwn(input, 'expectedRevision')
        : undefined,
      expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
    },
    { allowUnknownKeys: false },
  );
  if (!cmdRes.ok) {
    return cmdRes;
  }

  const rawBodyTaskId = readOwn(input, 'taskId');
  if (pathTaskId !== undefined && !isValidWb30Identifier(pathTaskId)) {
    return wb30Err('VALIDATION_ERROR', 'Path taskId must be a valid identifier.');
  }
  if (
    pathTaskId !== undefined &&
    rawBodyTaskId !== undefined &&
    rawBodyTaskId !== pathTaskId
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Body taskId does not match path taskId.',
    );
  }
  const taskId = rawBodyTaskId ?? pathTaskId;
  if (!isValidWb30Identifier(taskId)) {
    return wb30Err('VALIDATION_ERROR', 'taskId must be a valid identifier.');
  }

  const done = readOwn(input, 'done');
  if (typeof done !== 'boolean') {
    return wb30Err('VALIDATION_ERROR', 'done must be a boolean.');
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      taskId,
      done,
    }),
  );
}

export function parseSetDecisionDeferralInput(
  input: unknown,
  pathDecisionId?: string,
): Wb30Result<SetDecisionDeferralCmd & Readonly<{ until: string | null }>> {
  const guard = assertNoForbiddenKeys(input, 'setDecisionDeferral');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Decision deferral payload must be a plain object.',
    );
  }
  const keyCheck = checkAllowedOwnKeys(
    input,
    DECISION_DEFERRAL_KEYS,
    'setDecisionDeferral',
  );
  if (!keyCheck.ok) {
    return keyCheck;
  }

  const cmdRes = parseCmd(
    {
      operationId: readOwn(input, 'operationId'),
      space: readOwn(input, 'space'),
      expectedRevision: Object.hasOwn(input, 'expectedRevision')
        ? readOwn(input, 'expectedRevision')
        : undefined,
      expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
    },
    { allowUnknownKeys: false },
  );
  if (!cmdRes.ok) {
    return cmdRes;
  }

  const rawBodyDecisionId = readOwn(input, 'decisionId');
  if (pathDecisionId !== undefined && !isValidWb30Identifier(pathDecisionId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Path decisionId must be a valid identifier.',
    );
  }
  if (
    pathDecisionId !== undefined &&
    rawBodyDecisionId !== undefined &&
    rawBodyDecisionId !== pathDecisionId
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Body decisionId does not match path decisionId.',
    );
  }
  const decisionId = rawBodyDecisionId ?? pathDecisionId;
  if (!isValidWb30Identifier(decisionId)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'decisionId must be a valid identifier.',
    );
  }

  const deferred = readOwn(input, 'deferred');
  if (typeof deferred !== 'boolean') {
    return wb30Err('VALIDATION_ERROR', 'deferred must be a boolean.');
  }

  const rawUntil = readOwn(input, 'until');
  let until: string | null = null;
  if (rawUntil !== undefined && rawUntil !== null) {
    if (!deferred) {
      return wb30Err(
        'VALIDATION_ERROR',
        'until must be null or omitted when deferred is false.',
      );
    }
    const untilRes = parseIsoDateTime(rawUntil, 'until');
    if (!untilRes.ok) {
      return untilRes;
    }
    until = untilRes.data;
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      decisionId,
      deferred,
      until,
    }),
  );
}

export function parseSelectedOptionIds(
  input: unknown,
  label = 'selectedOptionIds',
): Wb30Result<readonly string[]> {
  if (!Array.isArray(input) || input.length === 0) {
    return wb30Err(
      'VALIDATION_ERROR',
      `${label} must be a non-empty array of option identifiers.`,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!isValidWb30Identifier(item)) {
      return wb30Err(
        'VALIDATION_ERROR',
        `${label} contains an invalid option identifier.`,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return wb30Ok(Object.freeze(out));
}

export function parseRecordDecisionSubmissionInput(
  input: unknown,
): Wb30Result<RecordDecisionSubmissionCmd> {
  const guard = assertNoForbiddenKeys(input, 'recordDecisionSubmission');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Decision submission payload must be a plain object.',
    );
  }
  const keyCheck = checkAllowedOwnKeys(
    input,
    DECISION_SUBMISSION_KEYS,
    'recordDecisionSubmission',
  );
  if (!keyCheck.ok) {
    return keyCheck;
  }

  const cmdRes = parseCmd(
    {
      operationId: readOwn(input, 'operationId'),
      space: readOwn(input, 'space'),
      expectedRevision: Object.hasOwn(input, 'expectedRevision')
        ? readOwn(input, 'expectedRevision')
        : undefined,
      expectedPolicyEpoch: readOwn(input, 'expectedPolicyEpoch'),
    },
    { allowUnknownKeys: false },
  );
  if (!cmdRes.ok) {
    return cmdRes;
  }

  const decisionId = readOwn(input, 'decisionId');
  if (!isValidWb30Identifier(decisionId)) {
    return wb30Err('VALIDATION_ERROR', 'decisionId must be a valid identifier.');
  }

  const expectedDecisionVersion = readOwn(input, 'expectedDecisionVersion');
  if (
    typeof expectedDecisionVersion !== 'number' ||
    !Number.isSafeInteger(expectedDecisionVersion) ||
    expectedDecisionVersion < 1
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'expectedDecisionVersion must be a positive safe integer.',
    );
  }

  const optionsRes = parseSelectedOptionIds(readOwn(input, 'selectedOptionIds'));
  if (!optionsRes.ok) {
    return optionsRes;
  }

  const rawReject = readOwn(input, 'rejectWithError');
  let rejectWithError: RecordDecisionSubmissionCmd['rejectWithError'];
  if (rawReject !== undefined) {
    if (!isPlainRecord(rawReject)) {
      return wb30Err('VALIDATION_ERROR', 'rejectWithError must be an object.');
    }
    const code = readOwn(rawReject, 'code');
    const message = readOwn(rawReject, 'message');
    const retryable = readOwn(rawReject, 'retryable');
    if (
      code !== 'REVISION_CONFLICT' &&
      code !== 'VALIDATION_ERROR' &&
      code !== 'FORBIDDEN'
    ) {
      return wb30Err('VALIDATION_ERROR', 'Unsupported rejectWithError.code.');
    }
    if (typeof message !== 'string' || message.trim().length === 0) {
      return wb30Err(
        'VALIDATION_ERROR',
        'rejectWithError.message must be a non-empty string.',
      );
    }
    if (retryable !== undefined && typeof retryable !== 'boolean') {
      return wb30Err(
        'VALIDATION_ERROR',
        'rejectWithError.retryable must be a boolean.',
      );
    }
    rejectWithError = Object.freeze({
      code,
      message,
      ...(retryable !== undefined ? { retryable } : {}),
    });
  }

  return wb30Ok(
    Object.freeze({
      ...cmdRes.data,
      decisionId,
      expectedDecisionVersion,
      selectedOptionIds: optionsRes.data,
      ...(rejectWithError !== undefined ? { rejectWithError } : {}),
    }),
  );
}

export function parseReconcileDecisionOperationInput(
  input: unknown,
): Wb30Result<ReconcileDecisionOperationInput> {
  const guard = assertNoForbiddenKeys(input, 'reconcileDecisionOperation');
  if (!guard.ok) {
    return guard;
  }
  if (!isPlainRecord(input)) {
    return wb30Err(
      'VALIDATION_ERROR',
      'Reconcile input must be a plain object.',
    );
  }
  const keyCheck = checkAllowedOwnKeys(
    input,
    RECONCILE_INPUT_KEYS,
    'reconcileDecisionOperation',
  );
  if (!keyCheck.ok) {
    return keyCheck;
  }

  const decisionId = readOwn(input, 'decisionId');
  if (!isValidWb30Identifier(decisionId)) {
    return wb30Err('VALIDATION_ERROR', 'decisionId must be a valid identifier.');
  }

  const operationId = readOwn(input, 'operationId');
  if (!isValidWb30Identifier(operationId)) {
    return wb30Err('VALIDATION_ERROR', 'operationId must be a valid identifier.');
  }

  const expectedDecisionVersion = readOwn(input, 'expectedDecisionVersion');
  if (
    typeof expectedDecisionVersion !== 'number' ||
    !Number.isSafeInteger(expectedDecisionVersion) ||
    expectedDecisionVersion < 1
  ) {
    return wb30Err(
      'VALIDATION_ERROR',
      'expectedDecisionVersion must be a positive safe integer.',
    );
  }

  const optionsRes = parseSelectedOptionIds(
    readOwn(input, 'expectedSelectedOptionIds'),
    'expectedSelectedOptionIds',
  );
  if (!optionsRes.ok) {
    return optionsRes;
  }

  return wb30Ok(
    Object.freeze({
      decisionId,
      operationId,
      expectedDecisionVersion,
      expectedSelectedOptionIds: optionsRes.data,
    }),
  );
}
