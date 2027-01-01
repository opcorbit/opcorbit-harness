import type { ByosDriverId, CircuitBreakerFallbackDecision, ReasoningEffort } from './types';

export type ByosDriverErrorCode =
  // W0-A / R1-01 Channel Auth & Policy Errors
  | 'ERR_CHANNEL_AUTH_REQUIRED'
  | 'ERR_CHANNEL_POLICY_DENIED'
  | 'ERR_CHANNEL_PROVIDER_MISMATCH'
  | 'ERR_CHANNEL_POLICY_EPOCH_STALE'
  | 'ERR_SWITCH_MODEL_NOT_VERIFIED'
  | 'ERR_FORBIDDEN_ROLE_CHANNEL_ESCALATION'
  | 'ERR_CHANNEL_TOKEN_EXPIRED'
  | 'ERR_CHANNEL_TOKEN_INVALID'
  | 'ERR_AGY_MODEL_UNSUPPORTED'
  | 'ERR_AGY_EFFORT_UNSUPPORTED'
  | 'ERR_AGY_BUCKET_LOCK_REQUIRED'
  // R1-02 Codex Dual-Mode Worktree Isolation Errors
  | 'ERR_CODEX_WORKTREE_REQUIRED'
  | 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN'
  | 'ERR_CODEX_INVALID_CWD'
  | 'ERR_CODEX_SESSION_ID_INVALID'
  | 'ERR_CODEX_RESUME_SANDBOX_UNSUPPORTED'
  // R1-03 Grok Strict Whitelist Errors
  | 'ERR_GROK_MODEL_FORBIDDEN'
  | 'ERR_GROK_ALLOWLIST_VIOLATION'
  | 'ERR_GROK_SESSION_ID_INVALID'
  // R1-07 Protocol Contract & Circuit Breaker Errors
  | 'ERR_CLI_VERSION_UNSUPPORTED'
  | 'ERR_CLI_BINARY_UNAVAILABLE'
  | 'ERR_PROTOCOL_MALFORMED_JSON'
  | 'ERR_PROTOCOL_UNKNOWN_EVENT'
  | 'ERR_PROTOCOL_VERSION_DRIFT'
  | 'ERR_PROTOCOL_INCOMPLETE_STREAM'
  | 'ERR_PROTOCOL_CONTRADICTORY_TERMINAL'
  | 'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED'
  | 'ERR_PROCESS_NON_ZERO_EXIT'
  | 'ERR_PROCESS_TIMEOUT'
  | 'ERR_PROCESS_ABORTED'
  | 'ERR_PROCESS_SPAWN_FAILED'
  | 'ERR_CIRCUIT_BREAKER_OPEN'
  | 'ERR_SILENT_DOWNGRADE_FORBIDDEN'
  // Runtime Guard & Input Safety Errors
  | 'ERR_SESSION_FENCE_REVOKED'
  | 'ERR_RUN_ALREADY_ACTIVE'
  | 'ERR_INVALID_ABORT_SIGNAL'
  | 'ERR_INVALID_INPUT_NUL_BYTE'
  | 'ERR_REASONING_EFFORT_INVALID'
  | 'ERR_DRIVER_NOT_REGISTERED';

export type ByosHttpStatus = 400 | 401 | 403 | 404 | 409 | 422 | 502 | 503 | 504;

export interface ByosDriverErrorOptions {
  driverId?: ByosDriverId;
  httpStatus?: ByosHttpStatus;
  retryable?: boolean;
  details?: Readonly<Record<string, unknown>>;
  fallbackDecision?: CircuitBreakerFallbackDecision;
  cause?: unknown;
}

const CREDENTIAL_KEY = String.raw`(?<![\w-])(?:[\w-]*(?:api[_-]?key|(?:auth|access|refresh)[_-]?token|passw(?:or)?d|secret|private[_-]?key)|(?:[\w-]*[_-])?(?:token|key|credentials?))`;
// Stderr excerpts can end before a closing quote.
const CREDENTIAL_VALUE = String.raw`(?:"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|\\?(?=[\r\n]|$))|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|\\?(?=[\r\n]|$))|[^\s"',;}]+)`;
const AUTH_CREDENTIAL = String.raw`(?:Digest[ \t]+[^\r\n]+|(?:Bearer|Basic)[ \t]+${CREDENTIAL_VALUE})`;
const STANDALONE_CREDENTIAL_KEY = String.raw`(?<![A-Za-z0-9_])(?:api[_-]?key|private[_-]?key|(?:auth|access|refresh)[_-]token|credentials?)`;
const CREDENTIAL_ARGUMENT = new RegExp(
  String.raw`(${CREDENTIAL_KEY}["']?[ \t]*[:=][ \t]*|(?:(?=--)${CREDENTIAL_KEY}|${STANDALONE_CREDENTIAL_KEY})[ \t]+)(?:${AUTH_CREDENTIAL}|${CREDENTIAL_VALUE})`,
  'gi',
);
const STANDALONE_AUTH_CREDENTIAL = new RegExp(String.raw`\b${AUTH_CREDENTIAL}`, 'gi');

export function redactDriverDiagnostic(message: string): string {
  return message
    .replace(/(\bauthorization["']?[ \t]*[:=][ \t]*)[^\r\n]*/gi, '$1[REDACTED]')
    .replace(CREDENTIAL_ARGUMENT, '$1[REDACTED]')
    .replace(STANDALONE_AUTH_CREDENTIAL, '[REDACTED]');
}

const MAX_CAUSE_DEPTH = 4;
const MAX_AGGREGATE_ERRORS = 16;

// Keep clean Error identity. Only ancestors are cycles, not shared siblings.
function sanitizeCause(value: unknown, depth = 0, seen = new Set<Error>()): unknown {
  if (value === undefined || value === null || typeof value === 'boolean' ||
      typeof value === 'number' || typeof value === 'bigint') return value;
  if (typeof value === 'string') return redactDriverDiagnostic(value);
  if (!(value instanceof Error)) return redactDriverDiagnostic(String(value));
  if (depth >= MAX_CAUSE_DEPTH || seen.has(value)) return '[REDACTED]';

  seen.add(value);
  const { name, message, stack, cause } = value;
  const safeName = redactDriverDiagnostic(name);
  const safeMessage = redactDriverDiagnostic(message);
  const safeStack = typeof stack === 'string' ? redactDriverDiagnostic(stack) : undefined;
  const safeCause = cause === undefined ? undefined : sanitizeCause(cause, depth + 1, seen);
  const errors = (value as Error & { errors?: unknown }).errors;
  let safeErrors: unknown[] | undefined;
  let errorsChanged = false;
  if (Array.isArray(errors)) {
    safeErrors = [];
    for (let i = 0; i < Math.min(errors.length, MAX_AGGREGATE_ERRORS); i++) {
      const original = errors[i];
      const safe = sanitizeCause(original, depth + 1, seen);
      safeErrors.push(safe);
      if (!Object.is(safe, original)) errorsChanged = true;
    }
    if (errors.length > MAX_AGGREGATE_ERRORS) {
      safeErrors.push('[REDACTED]');
      errorsChanged = true;
    }
  }
  seen.delete(value);

  if (!errorsChanged && safeName === name && safeMessage === message &&
      safeStack === stack && Object.is(safeCause, cause)) return value;

  const options = 'cause' in value ? { cause: safeCause } : undefined;
  const copy = value instanceof AggregateError
    ? new AggregateError(safeErrors ?? [], safeMessage, options)
    : new Error(safeMessage, options);
  if (safeErrors && !(value instanceof AggregateError)) Object.assign(copy, { errors: safeErrors });
  copy.name = safeName;
  copy.stack = safeStack;
  return copy;
}

export class ByosDriverError extends Error {
  readonly code: ByosDriverErrorCode;
  readonly driverId?: ByosDriverId;
  readonly httpStatus: ByosHttpStatus;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly fallbackDecision?: CircuitBreakerFallbackDecision;

  constructor(
    code: ByosDriverErrorCode,
    message: string,
    options?: ByosDriverErrorOptions,
  ) {
    let cause = options?.cause;
    if (cause !== undefined) {
      try {
        cause = sanitizeCause(cause);
      } catch {
        cause = 'Cause could not be formatted';
      }
    }
    super(redactDriverDiagnostic(message), cause === undefined ? undefined : { cause });
    this.name = 'ByosDriverError';
    this.code = code;
    this.driverId = options?.driverId;
    this.httpStatus = options?.httpStatus ?? defaultHttpStatusForCode(code);
    this.retryable = options?.retryable ?? false;
    const details = options?.details;
    this.details =
      code === 'ERR_PROCESS_NON_ZERO_EXIT' &&
      options?.driverId !== undefined &&
      details?.failureKind === undefined &&
      hasQuotaExhaustionDiagnostic(message)
        ? { ...details, failureKind: 'quota_exhausted' }
        : details;
    this.fallbackDecision = options?.fallbackDecision;
  }
}

export function isByosDriverError(error: unknown): error is ByosDriverError {
  return error instanceof ByosDriverError;
}

const PROCESS_ERROR_PREFIX =
  /^(?:(?:agy(?: ACP)?|codex|grok) exited with (?:non-zero )?code -?\d+|agy ACP RPC error):[ \t]*/i;
const ERROR_LABEL = /^(?:api )?error(?: code)?:[ \t]*/i;
const HTTP_STATUS_PREFIX =
  /^(?:(?:http(?:\/\d+(?:\.\d+)?)?(?: error| status)?|unexpected status|status(?: code)?)[ \t]*[:=]?[ \t]*)?[45]\d{2}(?=[ \t:.,(-]|$)(?: (?:too many requests|service unavailable))?[ \t]*[:.,-]?[ \t]*/i;

const QUOTA_QUALIFIER = String.raw`[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*(?:['’]s)?`;
const QUOTA_SUBJECT = String.raw`(?:(?:your|the) )?((?:${QUOTA_QUALIFIER} ){0,2})quota(?: limit)?`;
const QUOTA_SCOPE = String.raw`(?: for (?:(?:this|the|your) )?(?:account|organization|project|model|subscription))?`;
const QUOTA_PASSIVE_STATEMENT = new RegExp(
  String.raw`^${QUOTA_SUBJECT}${QUOTA_SCOPE} (?:(?:is|was|has been) )?(?:exhausted|exceeded)${QUOTA_SCOPE}$`,
  'i',
);
const QUOTA_ACTIVE_STATEMENT = new RegExp(
  String.raw`^you (?:have )?(?:exhausted|exceeded) ${QUOTA_SUBJECT}$`,
  'i',
);
const QUOTA_SCOPE_WORDS = new Set([
  'account', 'api', 'billing', 'bucket', 'current', 'daily', 'model', 'monthly',
  'organization', 'plan', 'project', 'provider', 'request', 'service', 'session',
  'subscription', 'team', 'tenant', 'token', 'usage', 'user', 'weekly', 'workspace',
]);
const NON_ASSERTIVE_QUOTA_WORDS = new Set([
  'never', 'no', 'non', 'not', 'without',
  'expected', 'false', 'hypothetical', 'maybe', 'possible', 'potential', 'suspected', 'unconfirmed', 'unverified',
  'audit', 'check', 'checking', 'debug', 'example', 'file', 'filename', 'info', 'log', 'logged',
  'logging', 'message', 'note', 'notice', 'report', 'reported', 'trace', 'warn', 'warning',
]);
const QUOTA_CODE = /^(?:quota_exhausted|insufficient_quota)$/i;
const QUOTA_ADVICE = /[,.:;] (?:please )?(?:check your plan and billing details|try again later)$/i;

function isAffirmativeQuotaStatement(diagnostic: string): boolean {
  const match = QUOTA_PASSIVE_STATEMENT.exec(diagnostic) ?? QUOTA_ACTIVE_STATEMENT.exec(diagnostic);
  if (!match) return false;

  const qualifiers = match[1]?.trim().toLowerCase();
  if (!qualifiers) return true;

  const words = qualifiers.split(' ').map((word) => word.replace(/['’]s$/, ''));
  if (words.some((word) => word.split(/[-_]/).some((part) => NON_ASSERTIVE_QUOTA_WORDS.has(part)))) {
    return false;
  }

  // An owner may qualify quota directly. A two-word qualifier must also name a scope or limit type.
  return words.length === 1 || words.some((word) => QUOTA_SCOPE_WORDS.has(word));
}

function hasQuotaExhaustionDiagnostic(message: string): boolean {
  const text = message.replace(PROCESS_ERROR_PREFIX, '');
  return text.split(/\r?\n/).some((line) => {
    let diagnostic = line.trim()
      .replace(ERROR_LABEL, '')
      .replace(HTTP_STATUS_PREFIX, '')
      .replace(ERROR_LABEL, '')
      .replace(/[.!]$/, '');
    if (diagnostic.startsWith('(') && diagnostic.endsWith(')')) {
      diagnostic = diagnostic.slice(1, -1).trim();
    }

    // Require a complete affirmative diagnostic so paths, negation and bare statuses stay ordinary.
    return QUOTA_CODE.test(diagnostic) || isAffirmativeQuotaStatement(diagnostic.replace(QUOTA_ADVICE, ''));
  });
}

function defaultHttpStatusForCode(code: ByosDriverErrorCode): ByosHttpStatus {
  switch (code) {
    case 'ERR_CHANNEL_AUTH_REQUIRED':
    case 'ERR_CHANNEL_TOKEN_EXPIRED':
    case 'ERR_CHANNEL_TOKEN_INVALID':
      return 401;
    case 'ERR_CHANNEL_POLICY_DENIED':
    case 'ERR_CHANNEL_PROVIDER_MISMATCH':
    case 'ERR_SWITCH_MODEL_NOT_VERIFIED':
    case 'ERR_FORBIDDEN_ROLE_CHANNEL_ESCALATION':
    case 'ERR_CODEX_WORKTREE_REQUIRED':
    case 'ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN':
    case 'ERR_GROK_MODEL_FORBIDDEN':
    case 'ERR_GROK_ALLOWLIST_VIOLATION':
    case 'ERR_SILENT_DOWNGRADE_FORBIDDEN':
      return 403;
    case 'ERR_DRIVER_NOT_REGISTERED':
      return 404;
    case 'ERR_CHANNEL_POLICY_EPOCH_STALE':
    case 'ERR_SESSION_FENCE_REVOKED':
    case 'ERR_RUN_ALREADY_ACTIVE':
    case 'ERR_PROCESS_ABORTED':
    case 'ERR_AGY_BUCKET_LOCK_REQUIRED':
      return 409;
    case 'ERR_INVALID_ABORT_SIGNAL':
    case 'ERR_INVALID_INPUT_NUL_BYTE':
    case 'ERR_REASONING_EFFORT_INVALID':
    case 'ERR_CODEX_INVALID_CWD':
    case 'ERR_CODEX_SESSION_ID_INVALID':
    case 'ERR_GROK_SESSION_ID_INVALID':
    case 'ERR_AGY_MODEL_UNSUPPORTED':
    case 'ERR_AGY_EFFORT_UNSUPPORTED':
      return 422;
    case 'ERR_PROTOCOL_MALFORMED_JSON':
    case 'ERR_PROTOCOL_UNKNOWN_EVENT':
    case 'ERR_PROTOCOL_VERSION_DRIFT':
    case 'ERR_PROTOCOL_INCOMPLETE_STREAM':
    case 'ERR_PROTOCOL_CONTRADICTORY_TERMINAL':
    case 'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED':
    case 'ERR_PROCESS_NON_ZERO_EXIT':
      return 502;
    case 'ERR_PROCESS_TIMEOUT':
      return 504;
    case 'ERR_CLI_VERSION_UNSUPPORTED':
    case 'ERR_CLI_BINARY_UNAVAILABLE':
    case 'ERR_PROCESS_SPAWN_FAILED':
    case 'ERR_CIRCUIT_BREAKER_OPEN':
    case 'ERR_CODEX_RESUME_SANDBOX_UNSUPPORTED':
      return 503;
  }
}

const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set<ReasoningEffort>(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

export function assertValidReasoningEffort(effort: unknown, driverId: ByosDriverId): ReasoningEffort {
  if (typeof effort !== 'string' || !VALID_REASONING_EFFORTS.has(effort)) {
    throw new ByosDriverError(
      'ERR_REASONING_EFFORT_INVALID',
      `Invalid reasoning effort "${String(effort)}" for "${driverId}" driver (allowed: none, low, medium, high, xhigh, max)`,
      { driverId, httpStatus: 422, details: { requestedEffort: effort } },
    );
  }
  return effort as ReasoningEffort;
}
