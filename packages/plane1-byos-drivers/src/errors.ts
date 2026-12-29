import type { ByosDriverId, CircuitBreakerFallbackDecision } from './types';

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
  | 'ERR_INVALID_INPUT_NUL_BYTE'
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
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ByosDriverError';
    this.code = code;
    this.driverId = options?.driverId;
    this.httpStatus = options?.httpStatus ?? defaultHttpStatusForCode(code);
    this.retryable = options?.retryable ?? false;
    this.details = options?.details;
    this.fallbackDecision = options?.fallbackDecision;
  }
}

export function isByosDriverError(error: unknown): error is ByosDriverError {
  return error instanceof ByosDriverError;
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
    case 'ERR_PROCESS_ABORTED':
    case 'ERR_AGY_BUCKET_LOCK_REQUIRED':
      return 409;
    case 'ERR_INVALID_INPUT_NUL_BYTE':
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
