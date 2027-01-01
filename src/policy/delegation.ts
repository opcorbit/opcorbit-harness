import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  ActorIdSchema,
  AuthorizationDestinationSchema,
  AuthorizationPurposeSchema,
  EpochSchema,
  ProjectIdSchema,
  TenantIdSchema,
  UniformNotFoundErrorSchema,
  type UniformNotFoundError,
} from '@contracts/index';
import { z } from 'zod';
import {
  MAX_DELEGATION_DEPTH,
  getScopeNotBeforeMs,
  isRootScopeGranter,
  narrowEffectiveScope,
  type AuthorizationDestination,
  type AuthorizationPurpose,
  type EffectiveAuthorizationScope,
} from './intersection';
import { isPolicyFieldName, isPolicyIdentifier } from './policy-names';
import { parseClockMs, PolicyTimestampSchema } from './timestamps';

export const DELEGATION_TOKEN_PREFIX = 'opcdel.v1' as const;

export const ScopedDelegationTokenPayloadSchema = z.object({
  tokenId: z.string().min(6).max(128),
  runId: z.string().min(6).max(128),
  tenantId: TenantIdSchema,
  projectId: ProjectIdSchema,
  opportunityId: z.string().min(3).max(64),
  granteeActorId: ActorIdSchema,
  granterActorId: ActorIdSchema,
  botInstanceId: z.string().min(3).max(64).nullable(),
  allowedFields: z.array(z.string().min(1).max(64).refine(isPolicyFieldName)).min(1),
  allowedTools: z.array(z.string().min(1).max(128).refine(isPolicyIdentifier)).min(1),
  delegationDepth: z.number().int().min(1).max(MAX_DELEGATION_DEPTH).optional(),
  purpose: AuthorizationPurposeSchema,
  destination: AuthorizationDestinationSchema,
  policyEpoch: EpochSchema,
  controlEpoch: EpochSchema,
  inheritsCreatorPrivileges: z.literal(false),
  issuedAt: PolicyTimestampSchema,
  expiresAt: PolicyTimestampSchema,
});

export type ScopedDelegationTokenPayload = z.infer<
  typeof ScopedDelegationTokenPayloadSchema
>;

export interface MintDelegationTokenInput {
  effectiveScope: EffectiveAuthorizationScope;
  runId: string;
  granterActorId: string;
  allowedTools: readonly string[];
  /**
   * Optional further narrowing of fields / expiresAt / opportunityId.
   */
  allowedFields?: readonly string[];
  opportunityId?: string;
  expiresAt?: string;
  tokenId?: string;
  /** Required for child minting. Root minting requires an evaluated single grant and its issuer. */
  parentToken?: string;
  currentControlEpoch?: VerifyDelegationTokenContext['currentControlEpoch'];
  assertNotRevokedSync?: VerifyDelegationTokenContext['assertNotRevokedSync'];
  signingSecret: string | Buffer;
  now?: Date | string;
}

export interface MintedDelegationToken {
  token: string;
  payload: ScopedDelegationTokenPayload;
  tokenSha256: string;
}

export interface VerifyDelegationTokenContext {
  signingSecret: string | Buffer;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  runId?: string;
  requiredTool?: string;
  requiredFields?: readonly string[];
  purpose?: AuthorizationPurpose;
  destination?: AuthorizationDestination;
  currentPolicyEpoch: number;
  currentControlEpoch: number;
  now?: Date | string;
  /**
   * Optional synchronous out-of-event-loop revocation check (C01 Atomics).
   * Must throw if revoked or control heartbeat expired.
   */
  assertNotRevokedSync?: (
    partitionKey: string,
    expectedControlEpoch: number,
  ) => void;
}

export type DelegationVerificationErrorCode =
  | 'MALFORMED_TOKEN'
  | 'INVALID_SIGNATURE'
  | 'INVALID_PAYLOAD'
  | 'BOT_CREATOR_INHERITANCE_FORBIDDEN'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_NOT_YET_VALID'
  | 'TENANT_MISMATCH'
  | 'PROJECT_MISMATCH'
  | 'OPPORTUNITY_MISMATCH'
  | 'RUN_ID_MISMATCH'
  | 'TOOL_NOT_ALLOWED'
  | 'FIELD_NOT_ALLOWED'
  | 'PURPOSE_MISMATCH'
  | 'DESTINATION_MISMATCH'
  | 'POLICY_EPOCH_MISMATCH'
  | 'CONTROL_EPOCH_STALE'
  | 'REVOKED_BY_CONTROL_PLANE';

export type VerifyDelegationTokenResult =
  | {
      valid: true;
      payload: ScopedDelegationTokenPayload;
    }
  | {
      valid: false;
      code: DelegationVerificationErrorCode;
      message: string;
    };

function requireSigningSecret(secret: string | Buffer): Buffer {
  const buf = Buffer.isBuffer(secret) ? secret : Buffer.from(secret, 'utf8');
  if (buf.byteLength < 32) {
    throw new Error(
      'Delegation token signingSecret must be at least 32 bytes',
    );
  }
  return buf;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([a], [b]) => a.localeCompare(b),
    );
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function computeHmacSignature(
  encodedPayload: string,
  secret: Buffer,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${DELEGATION_TOKEN_PREFIX}.${encodedPayload}`)
    .digest('base64url');
}

/**
 * Mints a per-run minimal scoped delegation token bound to:
 * - policyEpoch & controlEpoch
 * - a single explicit opportunityId
 * - an explicit non-empty tool/action allowlist
 * - strictly narrowed allowedFields and expiresAt
 * - inheritsCreatorPrivileges = false
 */
export function mintDelegationToken(
  input: MintDelegationTokenInput,
): MintedDelegationToken {
  const { effectiveScope, parentToken } = input;
  const grantCount = effectiveScope.grantIds.length;
  if (grantCount < 1 || grantCount > MAX_DELEGATION_DEPTH) {
    throw new Error('Delegation depth is outside the allowed range');
  }
  const nowMs = parseClockMs(input.now);
  if (!Number.isFinite(nowMs)) throw new Error('Invalid delegation clock timestamp');
  const notBeforeMs = getScopeNotBeforeMs(effectiveScope);
  if (notBeforeMs !== undefined && nowMs < notBeforeMs) {
    throw new Error('Cannot mint delegation token: GRANT_NOT_YET_VALID');
  }
  if (parentToken === undefined && ('parentToken' in input || grantCount !== 1 ||
    !isRootScopeGranter(effectiveScope, input.granterActorId))) {
    throw new Error('Delegation requires a parent token or an evaluated root grant issued by the granter');
  }
  if (parentToken !== undefined && !isPolicyIdentifier(parentToken)) {
    throw new Error('Invalid parent token');
  }

  const secret = requireSigningSecret(input.signingSecret);
  const nowDate = new Date(nowMs);
  const issuedAt = nowDate.toISOString();

  const narrowed = narrowEffectiveScope(
    effectiveScope,
    {
      allowedFields: input.allowedFields ?? effectiveScope.allowedFields,
      expiresAt: input.expiresAt ?? effectiveScope.expiresAt,
      opportunityId: input.opportunityId ?? effectiveScope.opportunityId ?? undefined,
    },
    nowDate,
  );

  if (!narrowed.allowed) {
    throw new Error(
      `Cannot mint delegation token: ${narrowed.reasonCode} (${narrowed.message})`,
    );
  }

  const scope = narrowed.effectiveScope;
  if (!scope.opportunityId) {
    throw new Error(
      'Delegation token MUST be bound to a single non-null opportunityId',
    );
  }

  const dedupedTools = [...new Set(input.allowedTools)].sort();
  if (dedupedTools.length === 0) {
    throw new Error(
      'Delegation token MUST specify a non-empty allowedTools allowlist',
    );
  }

  const currentControlEpoch = input.currentControlEpoch === undefined ? scope.controlEpoch : input.currentControlEpoch;
  if (!EpochSchema.safeParse(currentControlEpoch).success || scope.controlEpoch < currentControlEpoch) {
    throw new Error('Delegation scope has an invalid or stale control epoch');
  }

  let delegationDepth = 1;
  if (parentToken !== undefined) {
    const parent = verifyDelegationToken(parentToken, {
      signingSecret: secret,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      opportunityId: scope.opportunityId,
      runId: input.runId,
      requiredFields: scope.allowedFields,
      purpose: scope.purpose,
      destination: scope.destination,
      currentPolicyEpoch: scope.policyEpoch,
      currentControlEpoch,
      now: nowDate,
      assertNotRevokedSync: input.assertNotRevokedSync,
    });
    if (!parent.valid) throw new Error(`Invalid parent token: ${parent.code}`);
    if (parent.payload.delegationDepth === undefined || parent.payload.granteeActorId !== input.granterActorId ||
      parent.payload.botInstanceId !== scope.botInstanceId ||
      parent.payload.controlEpoch !== scope.controlEpoch ||
      Date.parse(scope.expiresAt) > Date.parse(parent.payload.expiresAt) ||
      dedupedTools.some((tool) => !parent.payload.allowedTools.includes(tool))) {
      throw new Error('Delegation must be authorized by its parent token');
    }
    delegationDepth = Math.max(grantCount, parent.payload.delegationDepth + 1);
  } else if (input.assertNotRevokedSync !== undefined) {
    try {
      input.assertNotRevokedSync(`${scope.tenantId}:${scope.opportunityId}`, scope.controlEpoch);
    } catch (cause) {
      throw new Error('REVOKED_BY_CONTROL_PLANE', { cause });
    }
  }
  if (delegationDepth > MAX_DELEGATION_DEPTH) {
    throw new Error('Delegation depth is outside the allowed range');
  }

  const tokenId =
    input.tokenId ?? `del_${crypto.randomBytes(12).toString('hex')}`;

  const payload = ScopedDelegationTokenPayloadSchema.parse({
    tokenId,
    runId: input.runId,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    opportunityId: scope.opportunityId,
    granteeActorId: scope.granteeActorId,
    granterActorId: input.granterActorId,
    botInstanceId: scope.botInstanceId,
    allowedFields: [...scope.allowedFields],
    allowedTools: dedupedTools,
    delegationDepth,
    purpose: scope.purpose,
    destination: scope.destination,
    policyEpoch: scope.policyEpoch,
    controlEpoch: scope.controlEpoch,
    inheritsCreatorPrivileges: false,
    issuedAt,
    expiresAt: scope.expiresAt,
  });

  const encodedPayload = Buffer.from(canonicalJson(payload), 'utf8').toString(
    'base64url',
  );
  const signature = computeHmacSignature(encodedPayload, secret);
  const token = `${DELEGATION_TOKEN_PREFIX}.${encodedPayload}.${signature}`;
  const tokenSha256 = crypto.createHash('sha256').update(token).digest('hex');

  return {
    token,
    payload,
    tokenSha256,
  };
}

/**
 * Verifies a per-run scoped delegation token with constant-time MAC check,
 * strict scope/tool/epoch validation, and optional synchronous C01 revocation check.
 */
export function verifyDelegationToken(
  token: string,
  context: VerifyDelegationTokenContext,
): VerifyDelegationTokenResult {
  const secret = requireSigningSecret(context.signingSecret);
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (
    parts.length !== 4 ||
    `${parts[0]}.${parts[1]}` !== DELEGATION_TOKEN_PREFIX ||
    !parts[2] ||
    !parts[3]
  ) {
    return {
      valid: false,
      code: 'MALFORMED_TOKEN',
      message: 'Malformed delegation token envelope',
    };
  }

  const encodedPayload = parts[2];
  const providedSig = parts[3];
  const expectedSig = computeHmacSignature(encodedPayload, secret);

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (
    providedBuf.byteLength !== expectedBuf.byteLength ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return {
      valid: false,
      code: 'INVALID_SIGNATURE',
      message: 'Delegation token signature verification failed',
    };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8'),
    );
  } catch {
    return {
      valid: false,
      code: 'INVALID_PAYLOAD',
      message: 'Delegation token payload is not valid JSON',
    };
  }

  if (
    typeof rawJson === 'object' &&
    rawJson !== null &&
    (rawJson as { inheritsCreatorPrivileges?: unknown })
      .inheritsCreatorPrivileges !== false
  ) {
    return {
      valid: false,
      code: 'BOT_CREATOR_INHERITANCE_FORBIDDEN',
      message: 'Delegation token cannot inherit creator privileges',
    };
  }

  const parsed = ScopedDelegationTokenPayloadSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      valid: false,
      code: 'INVALID_PAYLOAD',
      message: `Invalid delegation token payload: ${parsed.error.issues[0]?.message ?? 'schema error'}`,
    };
  }

  const payload = parsed.data;
  const nowMs = parseClockMs(context.now);
  if (!Number.isFinite(nowMs) || nowMs >= Date.parse(payload.expiresAt)) {
    return {
      valid: false,
      code: 'TOKEN_EXPIRED',
      message: 'Delegation token has expired',
    };
  }

  if (nowMs < Date.parse(payload.issuedAt)) {
    return { valid: false, code: 'TOKEN_NOT_YET_VALID', message: 'Delegation token is not yet valid' };
  }

  if (payload.tenantId !== context.tenantId) {
    return {
      valid: false,
      code: 'TENANT_MISMATCH',
      message: 'Delegation token tenantId mismatch',
    };
  }
  if (payload.projectId !== context.projectId) {
    return {
      valid: false,
      code: 'PROJECT_MISMATCH',
      message: 'Delegation token projectId mismatch',
    };
  }
  if (payload.opportunityId !== context.opportunityId) {
    return {
      valid: false,
      code: 'OPPORTUNITY_MISMATCH',
      message: 'Delegation token opportunityId mismatch',
    };
  }
  if (context.runId !== undefined && payload.runId !== context.runId) {
    return {
      valid: false,
      code: 'RUN_ID_MISMATCH',
      message: 'Delegation token runId mismatch',
    };
  }
  if (context.purpose !== undefined && payload.purpose !== context.purpose) {
    return {
      valid: false,
      code: 'PURPOSE_MISMATCH',
      message: 'Delegation token purpose mismatch',
    };
  }
  if (
    context.destination !== undefined &&
    payload.destination !== context.destination
  ) {
    return {
      valid: false,
      code: 'DESTINATION_MISMATCH',
      message: 'Delegation token destination mismatch',
    };
  }
  if (payload.policyEpoch !== context.currentPolicyEpoch) {
    return {
      valid: false,
      code: 'POLICY_EPOCH_MISMATCH',
      message: 'Delegation token policyEpoch is stale',
    };
  }
  if (!EpochSchema.safeParse(context.currentControlEpoch).success ||
    payload.controlEpoch < context.currentControlEpoch) {
    return {
      valid: false,
      code: 'CONTROL_EPOCH_STALE',
      message: 'Delegation token controlEpoch is stale',
    };
  }
  if (
    context.requiredTool !== undefined &&
    !payload.allowedTools.includes(context.requiredTool)
  ) {
    return {
      valid: false,
      code: 'TOOL_NOT_ALLOWED',
      message: `Tool ${context.requiredTool} is not in token allowedTools`,
    };
  }
  if (context.requiredFields !== undefined) {
    const allowedSet = new Set(payload.allowedFields);
    const missing = [...context.requiredFields].filter((field) => !allowedSet.has(field));
    if (missing.length > 0) {
      return {
        valid: false,
        code: 'FIELD_NOT_ALLOWED',
        message: `Field(s) not allowed by delegation token: ${missing.join(', ')}`,
      };
    }
  }

  if (context.assertNotRevokedSync) {
    const partitionKey = `${payload.tenantId}:${payload.opportunityId}`;
    try {
      context.assertNotRevokedSync(partitionKey, payload.controlEpoch);
    } catch (err) {
      return {
        valid: false,
        code: 'REVOKED_BY_CONTROL_PLANE',
        message:
          err instanceof Error
            ? err.message
            : 'Revoked by out-of-loop control plane',
      };
    }
  }

  return {
    valid: true,
    payload,
  };
}

/**
 * G05 Uniform 404 Authorization Hiding Helper:
 * Returns an identical, strict 404 envelope for both nonexistent and
 * unauthorized resource IDs so callers cannot infer hidden resource existence.
 */
export function toUniformNotFound(requestId: string): UniformNotFoundError {
  return UniformNotFoundErrorSchema.parse({
    ok: false,
    status: 404,
    code: 'RESOURCE_NOT_FOUND',
    message: 'Resource not found',
    requestId,
  });
}

export interface ConstantWorkNotFoundOptions {
  /**
   * Minimum wall-clock floor (ms) normalized across nonexistent vs unauthorized
   * responses to suppress timing side channels (G05). Defaults to 4ms.
   */
  minDurationMs?: number;
  /**
   * Fixed number of SHA-256 digest rounds executed whenever a 404 path is
   * normalized so CPU work does not short-circuit on nonexistent IDs.
   */
  dummyHashRounds?: number;
}

function executeConstantDummyWork(seed: string, rounds: number): void {
  let acc = Buffer.from(seed, 'utf8');
  for (let i = 0; i < rounds; i++) {
    acc = crypto.createHash('sha256').update(acc).digest();
  }
}

async function padToFloorMs(startMs: number, minDurationMs: number): Promise<void> {
  const remaining = minDurationMs - (performance.now() - startMs);
  if (remaining > 1) {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.floor(remaining)),
    );
  }
  while (performance.now() - startMs < minDurationMs) {
    // Sub-millisecond finish for tight constant-work normalization
  }
}

export type UniformResourceLookupResult<T> =
  | { found: true; authorized: true; resource: T }
  | { found: false; authorized: false; error: UniformNotFoundError };

/**
 * G05 Side-Channel-Resistant Resource Resolver:
 * Evaluates resource existence & authorization and normalizes both
 * "nonexistent" and "exists-but-unauthorized" branches into the exact same
 * 404 UniformNotFoundError with constant-work normalization.
 */
export async function resolveAuthorizedOrUniformNotFound<T>(
  requestId: string,
  resourceId: string,
  lookupAndAuthorize: () => Promise<{ exists: boolean; authorized: boolean; resource?: T }>,
  options: ConstantWorkNotFoundOptions = {},
): Promise<UniformResourceLookupResult<T>> {
  const minDurationMs = options.minDurationMs ?? 4;
  const dummyHashRounds = options.dummyHashRounds ?? 32;
  const startMs = performance.now();

  const outcome = await lookupAndAuthorize();
  if (outcome.exists && outcome.authorized && outcome.resource !== undefined) {
    return {
      found: true,
      authorized: true,
      resource: outcome.resource,
    };
  }

  // Always perform identical constant work regardless of whether exists=true or exists=false
  executeConstantDummyWork(`${requestId}:${resourceId}`, dummyHashRounds);
  await padToFloorMs(startMs, minDurationMs);

  return {
    found: false,
    authorized: false,
    error: toUniformNotFound(requestId),
  };
}
