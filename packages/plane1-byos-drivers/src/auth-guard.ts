import { ByosDriverError } from './errors';
import type {
  AuthoritativeEpochSnapshot,
  ByosActorRole,
  ByosChannelAction,
  ByosDriverId,
  ChannelAuthorizationContext,
  ChannelPolicyDecision,
  PolicyEpochProvider,
  TokenSignatureVerifier,
  VerifiedChannelAuthorization,
  W0AByosChannelPolicyDecisionLike,
} from './types';

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validates W0-A / Wave 1 ChannelAuthToken + ChannelPolicyDecision strictly fail-closed
 * before spawning any local BYOS subprocess.
 *
 * Guarantees:
 * - Missing token or policy decision -> `ERR_CHANNEL_AUTH_REQUIRED`
 * - Read-only auditor role -> `ERR_FORBIDDEN_ROLE_CHANNEL_ESCALATION`
 * - `policyDecision.allowed !== true` or `action === 'preselect'` -> `ERR_CHANNEL_POLICY_DENIED`
 * - Provider mismatch (`allowedProvider !== requiredProvider`) -> `ERR_CHANNEL_PROVIDER_MISMATCH`
 * - Missing `switchModelVerified === true` -> `ERR_SWITCH_MODEL_NOT_VERIFIED`
 * - Expired token -> `ERR_CHANNEL_TOKEN_EXPIRED`
 * - Epoch mismatch or stale `policyEpoch` / `controlEpoch` -> `ERR_CHANNEL_POLICY_EPOCH_STALE`
 * - Optional HMAC/token signature hook failure -> `ERR_CHANNEL_TOKEN_INVALID`
 */
export function validateChannelAuthorization(params: {
  readonly requiredProvider: ByosDriverId;
  readonly authContext?: ChannelAuthorizationContext;
  readonly policyEpochProvider?: PolicyEpochProvider;
  readonly tokenSignatureVerifier?: TokenSignatureVerifier;
  readonly requestedModel?: string;
  readonly now?: Date;
}): VerifiedChannelAuthorization {
  const {
    requiredProvider,
    authContext,
    policyEpochProvider,
    tokenSignatureVerifier,
    requestedModel,
  } = params;
  const nowDate = params.now ?? new Date();
  const nowMs = nowDate.getTime();

  if (typeof policyEpochProvider !== 'function') {
    throw new ByosDriverError(
      'ERR_CHANNEL_AUTH_REQUIRED',
      `Authoritative policyEpochProvider is mandatory before invoking "${requiredProvider}" (fail-closed)`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
        details: { requiredProvider, missing: 'policyEpochProvider' },
      },
    );
  }

  if (typeof tokenSignatureVerifier !== 'function') {
    throw new ByosDriverError(
      'ERR_CHANNEL_AUTH_REQUIRED',
      `Authoritative tokenSignatureVerifier is mandatory before invoking "${requiredProvider}" (fail-closed)`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
        details: { requiredProvider, missing: 'tokenSignatureVerifier' },
      },
    );
  }

  let authoritativeEpochs: AuthoritativeEpochSnapshot;
  try {
    authoritativeEpochs = policyEpochProvider();
  } catch (err) {
    throw new ByosDriverError(
      'ERR_CHANNEL_AUTH_REQUIRED',
      `Authoritative policyEpochProvider threw while validating "${requiredProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
        cause: err,
      },
    );
  }

  if (
    !authoritativeEpochs ||
    !isNonNegativeSafeInteger(authoritativeEpochs.policyEpoch) ||
    !isNonNegativeSafeInteger(authoritativeEpochs.controlEpoch)
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_EPOCH_STALE',
      `Authoritative policyEpochProvider returned invalid epochs for "${requiredProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 409,
      },
    );
  }

  if (!authContext || !authContext.authToken || !authContext.policyDecision) {
    throw new ByosDriverError(
      'ERR_CHANNEL_AUTH_REQUIRED',
      `Channel authorization context (authToken + policyDecision) is mandatory before invoking "${requiredProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
        details: { requiredProvider },
      },
    );
  }

  const { authToken, policyDecision } = authContext;

  if (
    !authToken.tokenId?.trim() ||
    !authToken.tenantId?.trim() ||
    !authToken.actorId?.trim() ||
    !authToken.sessionId?.trim()
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_TOKEN_INVALID',
      `ChannelAuthToken is missing mandatory identity fields for "${requiredProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
      },
    );
  }

  if (
    authToken.actorRole === 'auditor_readonly' ||
    policyDecision.actorRole === 'auditor_readonly'
  ) {
    throw new ByosDriverError(
      'ERR_FORBIDDEN_ROLE_CHANNEL_ESCALATION',
      `Read-only auditor role is strictly forbidden from executing on "${requiredProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 403,
        details: {
          actorId: authToken.actorId,
          actorRole: authToken.actorRole,
        },
      },
    );
  }

  if (
    policyDecision.actorRole !== undefined &&
    policyDecision.actorRole !== authToken.actorRole
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_DENIED',
      `Role mismatch between authToken ("${authToken.actorRole}") and policyDecision ("${policyDecision.actorRole}")`,
      {
        driverId: requiredProvider,
        httpStatus: 403,
      },
    );
  }

  if (policyDecision.allowed !== true) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_DENIED',
      policyDecision.reason ??
        `ChannelPolicyDecision denied execution for "${requiredProvider}" (${policyDecision.reasonCode ?? 'POLICY_DENIED'})`,
      {
        driverId: requiredProvider,
        httpStatus: 403,
        details: {
          reasonCode: policyDecision.reasonCode ?? null,
          allowedProvider: policyDecision.allowedProvider,
        },
      },
    );
  }

  if (
    policyDecision.action !== 'execute_turn' &&
    policyDecision.action !== 'execute_rerun'
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_DENIED',
      `ChannelPolicyDecision action "${policyDecision.action}" does not authorize execution on "${requiredProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 403,
        details: { action: policyDecision.action },
      },
    );
  }

  if (authContext.isRerun === true && policyDecision.action !== 'execute_rerun') {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_DENIED',
      `Rerun dispatch on "${requiredProvider}" requires explicit execute_rerun policy decision`,
      {
        driverId: requiredProvider,
        httpStatus: 403,
        details: { action: policyDecision.action },
      },
    );
  }

  if (
    authToken.allowedProvider !== requiredProvider ||
    policyDecision.allowedProvider !== requiredProvider
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_PROVIDER_MISMATCH',
      `Channel authorization mismatch: required "${requiredProvider}", got token="${authToken.allowedProvider}" policy="${policyDecision.allowedProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 403,
        details: {
          requiredProvider,
          tokenAllowedProvider: authToken.allowedProvider,
          policyAllowedProvider: policyDecision.allowedProvider,
        },
      },
    );
  }

  if (policyDecision.switchModelVerified !== true) {
    throw new ByosDriverError(
      'ERR_SWITCH_MODEL_NOT_VERIFIED',
      `ChannelPolicyDecision for "${requiredProvider}" must have switchModelVerified=true before execution`,
      {
        driverId: requiredProvider,
        httpStatus: 403,
        details: { switchModelVerified: policyDecision.switchModelVerified },
      },
    );
  }

  const expiresMs = Date.parse(authToken.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    throw new ByosDriverError(
      'ERR_CHANNEL_TOKEN_EXPIRED',
      `ChannelAuthToken "${authToken.tokenId}" expired at ${authToken.expiresAt}`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
        details: {
          tokenId: authToken.tokenId,
          expiresAt: authToken.expiresAt,
        },
      },
    );
  }

  if (
    !isNonNegativeSafeInteger(authToken.policyEpoch) ||
    !isNonNegativeSafeInteger(policyDecision.policyEpoch) ||
    !isNonNegativeSafeInteger(authToken.controlEpoch)
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_EPOCH_STALE',
      `Invalid non-integer policyEpoch or controlEpoch in channel authorization for "${requiredProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 409,
      },
    );
  }

  if (policyDecision.policyEpoch !== authToken.policyEpoch) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_EPOCH_STALE',
      `Policy epoch mismatch between token (${authToken.policyEpoch}) and decision (${policyDecision.policyEpoch})`,
      {
        driverId: requiredProvider,
        httpStatus: 409,
        details: {
          tokenPolicyEpoch: authToken.policyEpoch,
          decisionPolicyEpoch: policyDecision.policyEpoch,
        },
      },
    );
  }

  const effectiveCurrentPolicyEpoch =
    authContext.currentPolicyEpoch !== undefined &&
    isNonNegativeSafeInteger(authContext.currentPolicyEpoch)
      ? Math.max(authoritativeEpochs.policyEpoch, authContext.currentPolicyEpoch)
      : authoritativeEpochs.policyEpoch;

  if (authToken.policyEpoch < effectiveCurrentPolicyEpoch) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_EPOCH_STALE',
      `Stale policyEpoch (${authToken.policyEpoch} < current ${effectiveCurrentPolicyEpoch}) rejected fail-closed`,
      {
        driverId: requiredProvider,
        httpStatus: 409,
        details: {
          tokenPolicyEpoch: authToken.policyEpoch,
          currentPolicyEpoch: effectiveCurrentPolicyEpoch,
        },
      },
    );
  }

  if (
    policyDecision.controlEpoch !== undefined &&
    policyDecision.controlEpoch !== authToken.controlEpoch
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_EPOCH_STALE',
      `Control epoch mismatch between token (${authToken.controlEpoch}) and decision (${policyDecision.controlEpoch})`,
      {
        driverId: requiredProvider,
        httpStatus: 409,
      },
    );
  }

  const effectiveCurrentControlEpoch =
    authContext.currentControlEpoch !== undefined &&
    isNonNegativeSafeInteger(authContext.currentControlEpoch)
      ? Math.max(authoritativeEpochs.controlEpoch, authContext.currentControlEpoch)
      : authoritativeEpochs.controlEpoch;

  if (authToken.controlEpoch < effectiveCurrentControlEpoch) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_EPOCH_STALE',
      `Stale controlEpoch (${authToken.controlEpoch} < current ${effectiveCurrentControlEpoch}) rejected fail-closed`,
      {
        driverId: requiredProvider,
        httpStatus: 409,
        details: {
          tokenControlEpoch: authToken.controlEpoch,
          currentControlEpoch: effectiveCurrentControlEpoch,
        },
      },
    );
  }

  if (
    requestedModel &&
    authToken.allowedModels &&
    authToken.allowedModels.length > 0 &&
    !authToken.allowedModels.includes(requestedModel)
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_POLICY_DENIED',
      `Model "${requestedModel}" is not granted in ChannelAuthToken.allowedModels for "${requiredProvider}"`,
      {
        driverId: requiredProvider,
        httpStatus: 403,
        details: {
          requestedModel,
          allowedModels: [...authToken.allowedModels],
        },
      },
    );
  }

  if (!authToken.signature?.trim()) {
    throw new ByosDriverError(
      'ERR_CHANNEL_TOKEN_INVALID',
      `ChannelAuthToken "${authToken.tokenId}" is missing a cryptographic signature`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
      },
    );
  }

  let authoritativeSigValid = false;
  try {
    authoritativeSigValid = tokenSignatureVerifier(authToken) === true;
  } catch (err) {
    throw new ByosDriverError(
      'ERR_CHANNEL_TOKEN_INVALID',
      `ChannelAuthToken "${authToken.tokenId}" signature verifier threw an error`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
        cause: err,
      },
    );
  }

  if (!authoritativeSigValid) {
    throw new ByosDriverError(
      'ERR_CHANNEL_TOKEN_INVALID',
      `ChannelAuthToken "${authToken.tokenId}" failed authoritative cryptographic signature verification`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
      },
    );
  }

  if (
    authContext.verifyTokenSignature &&
    !authContext.verifyTokenSignature(authToken)
  ) {
    throw new ByosDriverError(
      'ERR_CHANNEL_TOKEN_INVALID',
      `ChannelAuthToken "${authToken.tokenId}" failed contextual cryptographic signature verification`,
      {
        driverId: requiredProvider,
        httpStatus: 401,
      },
    );
  }

  return {
    tokenId: authToken.tokenId,
    tenantId: authToken.tenantId,
    actorId: authToken.actorId,
    actorRole: authToken.actorRole,
    sessionId: authToken.sessionId,
    allowedProvider: requiredProvider,
    policyEpoch: authToken.policyEpoch,
    controlEpoch: authToken.controlEpoch,
    action: policyDecision.action,
    switchModelVerified: true,
    verifiedAt: nowDate.toISOString(),
  };
}

/**
 * Adapts a W0-A `ByosChannelPolicyDecision` produced by `evaluateByosChannelPolicy()`
 * into the Wave 1 `ChannelPolicyDecision` consumed by BYOS drivers.
 */
export function adaptW0AChannelPolicyDecision(params: {
  readonly decision: W0AByosChannelPolicyDecisionLike;
  readonly action: ByosChannelAction;
  readonly policyEpoch: number;
  readonly controlEpoch?: number;
  readonly switchModelVerified: boolean;
  readonly actorRole?: ByosActorRole;
  readonly decidedAt?: string;
}): ChannelPolicyDecision {
  const { decision } = params;
  if (decision.allowed) {
    return {
      allowed: true,
      allowedProvider: decision.rule.client,
      action: params.action,
      policyEpoch: params.policyEpoch,
      controlEpoch: params.controlEpoch,
      switchModelVerified: params.switchModelVerified,
      actorRole: params.actorRole,
      reasonCode: null,
      reason: null,
      decidedAt: params.decidedAt ?? new Date().toISOString(),
      wave1UnlockSatisfied: decision.rule.executionEnabled,
    };
  }
  return {
    allowed: false,
    allowedProvider: decision.rule.client,
    action: params.action,
    policyEpoch: params.policyEpoch,
    controlEpoch: params.controlEpoch,
    switchModelVerified: params.switchModelVerified,
    actorRole: params.actorRole,
    reasonCode: decision.code,
    reason: decision.message,
    decidedAt: params.decidedAt ?? new Date().toISOString(),
    wave1UnlockSatisfied: false,
  };
}
