import {
  ActorIdSchema,
  AuthorizationDestinationSchema,
  AuthorizationGrantSchema,
  AuthorizationPurposeSchema,
  EpochSchema,
  ProjectIdSchema,
  TenantIdSchema,
  type Actor,
  type AuthorizationGrant,
} from '@contracts/index';
import type { z } from 'zod';
import { isPolicyFieldName } from './policy-names';
import { parseClockMs, parseTimestampMs, PolicyTimestampSchema } from './timestamps';

const PolicyGrantSchema = AuthorizationGrantSchema.extend({
  issuedAt: PolicyTimestampSchema,
  expiresAt: PolicyTimestampSchema,
  revokedAt: PolicyTimestampSchema.nullable(),
});

export type AuthorizationPurpose = z.infer<typeof AuthorizationPurposeSchema>;
export type AuthorizationDestination = z.infer<
  typeof AuthorizationDestinationSchema
>;

export const MAX_DELEGATION_DEPTH = 8;

export type PolicyDenialCode =
  | 'INVALID_GRANT_SCHEMA'
  | 'BOT_CREATOR_INHERITANCE_FORBIDDEN'
  | 'ACTOR_INACTIVE'
  | 'TENANT_MISMATCH'
  | 'PROJECT_NOT_AUTHORIZED'
  | 'OPPORTUNITY_MISSING_OR_MISMATCH'
  | 'BOT_INSTANCE_MISMATCH'
  | 'PURPOSE_MISMATCH'
  | 'DESTINATION_MISMATCH'
  | 'EMPTY_ALLOWED_FIELDS_INTERSECTION'
  | 'FIELD_NOT_AUTHORIZED'
  | 'GRANT_REVOKED'
  | 'GRANT_EXPIRED'
  | 'GRANT_NOT_YET_VALID'
  | 'POLICY_EPOCH_MISMATCH'
  | 'CONTROL_EPOCH_STALE'
  | 'EMPTY_GRANT_CHAIN'
  | 'DELEGATION_CHAIN_TOO_DEEP'
  | 'DELEGATION_WIDENING_FORBIDDEN';

export interface PolicyRequestScope {
  tenantId: string;
  projectId: string;
  opportunityId: string | null;
  requestedFields: readonly string[];
  purpose: AuthorizationPurpose;
  destination: AuthorizationDestination;
  botInstanceId?: string | null;
  /**
   * When true (default), opportunityId must be explicitly non-null and
   * matched across all grants in the chain (prevents wildcard widening).
   */
  requireExplicitOpportunity?: boolean;
}

export interface PolicyIntersectionInput {
  actor: Actor;
  /**
   * One or more grants forming the authorization chain (e.g. root grant +
   * delegated sub-grants). Every dimension is strictly intersected across all
   * grants in the chain; missing or mismatched dimensions deny immediately.
   */
  grants: readonly AuthorizationGrant[];
  request: PolicyRequestScope;
  currentPolicyEpoch: number;
  currentControlEpoch?: number;
  now?: Date | string;
}

export interface EffectiveAuthorizationScope {
  tenantId: string;
  projectId: string;
  opportunityId: string | null;
  granteeActorId: string;
  botInstanceId: string | null;
  allowedFields: readonly string[];
  purpose: AuthorizationPurpose;
  destination: AuthorizationDestination;
  policyEpoch: number;
  controlEpoch: number;
  inheritsCreatorPrivileges: false;
  expiresAt: string;
  grantIds: readonly string[];
}

// Keep root authority tied to the evaluated scope, including its grant provenance.
const rootScopeGranters = new WeakMap<EffectiveAuthorizationScope, string>();
const scopeNotBeforeMs = new WeakMap<EffectiveAuthorizationScope, number>();

export function getScopeNotBeforeMs(scope: EffectiveAuthorizationScope): number | undefined {
  return scopeNotBeforeMs.get(scope);
}

export function isRootScopeGranter(scope: EffectiveAuthorizationScope, actorId: string): boolean {
  return typeof actorId === 'string' && rootScopeGranters.get(scope) === actorId;
}

export type PolicyIntersectionResult =
  | {
      allowed: true;
      effectiveScope: EffectiveAuthorizationScope;
    }
  | {
      allowed: false;
      reasonCode: PolicyDenialCode;
      message: string;
      deniedDimensions: readonly string[];
    };

function deny(
  reasonCode: PolicyDenialCode,
  message: string,
  deniedDimensions: readonly string[],
): PolicyIntersectionResult {
  return {
    allowed: false,
    reasonCode,
    message,
    deniedDimensions,
  };
}

function validFieldList(fields: unknown): fields is readonly string[] {
  if (!Array.isArray(fields)) return false;
  for (let i = 0; i < fields.length; i++) {
    if (!Object.hasOwn(fields, i) || !isPolicyFieldName(fields[i])) return false;
  }
  return true;
}

/**
 * Computes strict multi-dimensional authorization intersection across:
 *   (tenantId, projectId, opportunityId, allowedFields, purpose, destination,
 *    expiresAt, policyEpoch, controlEpoch)
 *
 * Security invariants (US-005, 010, 031, 057, 076, 098, 104):
 * - Bots NEVER inherit creator privileges (inheritsCreatorPrivileges must be false).
 * - Missing/mismatched dimension, revoked grant, expired TTL, or stale epoch
 *   denies immediately (fail-closed).
 */
export function computeAuthorizationIntersection(
  input: PolicyIntersectionInput,
): PolicyIntersectionResult {
  if (!input || !['actor', 'request', 'grants', 'currentPolicyEpoch'].every((key) => Object.hasOwn(input, key))) {
    return deny('INVALID_GRANT_SCHEMA', 'Policy input must supply its own authorization context', ['input']);
  }
  const request = { __proto__: null, ...input.request };
  const actor = { __proto__: null, ...input.actor };
  const nowMs = parseClockMs(input.now);
  if (!Number.isFinite(nowMs)) {
    return deny('GRANT_EXPIRED', 'Invalid evaluation clock timestamp', [
      'expiresAt',
    ]);
  }

  const requireExplicitOpportunity = request.requireExplicitOpportunity !== false;

  if (actor.active !== true) {
    return deny(
      'ACTOR_INACTIVE',
      `Actor ${actor.actorId} is inactive`,
      ['actor'],
    );
  }

  if (
    !TenantIdSchema.safeParse(request.tenantId).success ||
    !ProjectIdSchema.safeParse(request.projectId).success ||
    !ActorIdSchema.safeParse(actor.actorId).success ||
    !EpochSchema.safeParse(input.currentPolicyEpoch).success
  ) {
    return deny(
      'INVALID_GRANT_SCHEMA',
      'Invalid request identity or policyEpoch format',
      ['tenantId', 'projectId', 'policyEpoch'],
    );
  }

  if (
    input.currentControlEpoch !== undefined &&
    !EpochSchema.safeParse(input.currentControlEpoch).success
  ) {
    return deny('CONTROL_EPOCH_STALE', 'Invalid currentControlEpoch', [
      'controlEpoch',
    ]);
  }

  if (
    !AuthorizationPurposeSchema.safeParse(request.purpose).success
  ) {
    return deny('PURPOSE_MISMATCH', 'Invalid authorization purpose', [
      'purpose',
    ]);
  }

  if (
    !AuthorizationDestinationSchema.safeParse(request.destination).success
  ) {
    return deny('DESTINATION_MISMATCH', 'Invalid authorization destination', [
      'destination',
    ]);
  }

  if (actor.tenantId !== request.tenantId) {
    return deny(
      'TENANT_MISMATCH',
      'Actor tenantId does not match requested tenantId',
      ['tenantId'],
    );
  }

  if (!Array.isArray(actor.allowedProjectIds) ||
    !actor.allowedProjectIds.some((id, i) => Object.hasOwn(actor.allowedProjectIds, i) && id === request.projectId)) {
    return deny(
      'PROJECT_NOT_AUTHORIZED',
      'Actor is not authorized for requested projectId',
      ['projectId'],
    );
  }

  if (!Object.hasOwn(request, 'opportunityId') || (requireExplicitOpportunity && !request.opportunityId)) {
    return deny(
      'OPPORTUNITY_MISSING_OR_MISMATCH',
      'Explicit opportunityId is required for authorization intersection',
      ['opportunityId'],
    );
  }

  if (!Array.isArray(input.grants) || input.grants.length === 0) {
    return deny(
      'EMPTY_GRANT_CHAIN',
      'At least one explicit authorization grant is required; implicit creator privileges are forbidden',
      ['grants'],
    );
  }

  if (
    !request.requestedFields ||
    request.requestedFields.length === 0
  ) {
    return deny(
      'EMPTY_ALLOWED_FIELDS_INTERSECTION',
      'Requested fields list cannot be empty',
      ['allowedFields'],
    );
  }

  if (!validFieldList(request.requestedFields)) {
    return deny('FIELD_NOT_AUTHORIZED', 'Requested fields must be explicit, non-blank names', ['allowedFields']);
  }
  if (input.grants.length > MAX_DELEGATION_DEPTH) {
    return deny('DELEGATION_CHAIN_TOO_DEEP', 'Too many grants in authorization chain', ['grants']);
  }

  let previousGrant: AuthorizationGrant | undefined;
  let intersectedFields: Set<string> | null = null;
  let effectiveNotBeforeMs = Number.NEGATIVE_INFINITY;
  let minExpiresAtMs = Number.POSITIVE_INFINITY;
  let minExpiresAtIso = '';
  let minControlEpoch = Number.POSITIVE_INFINITY;
  const grantIds: string[] = [];
  const requestedBotInstanceId = request.botInstanceId ?? null;

  for (let i = 0; i < input.grants.length; i++) {
    const rawGrant = input.grants[i];
    if (!Object.hasOwn(input.grants, i) || !rawGrant ||
      !Object.keys(AuthorizationGrantSchema.shape).every((key) => Object.hasOwn(rawGrant, key))) {
      return deny('INVALID_GRANT_SCHEMA', 'Grant must supply its own policy fields', ['grant']);
    }
    // Explicit runtime guard before Zod parse so tampered creator inheritance
    // surfaces the dedicated denial code.
    if (rawGrant.inheritsCreatorPrivileges !== false) {
      return deny(
        'BOT_CREATOR_INHERITANCE_FORBIDDEN',
        'Bot/delegated grant MUST set inheritsCreatorPrivileges=false; creator privilege inheritance is strictly forbidden',
        ['inheritsCreatorPrivileges'],
      );
    }

    const parsed = PolicyGrantSchema.safeParse(rawGrant);
    if (!parsed.success) {
      return deny(
        'INVALID_GRANT_SCHEMA',
        `Authorization grant failed schema validation: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
        ['grant'],
      );
    }
    const grant = parsed.data;

    if (grant.revokedAt !== null) {
      return deny(
        'GRANT_REVOKED',
        `Grant ${grant.grantId} has been revoked`,
        ['revokedAt'],
      );
    }

    if (grant.tenantId !== request.tenantId) {
      return deny(
        'TENANT_MISMATCH',
        `Grant ${grant.grantId} tenantId mismatch`,
        ['tenantId'],
      );
    }

    if (grant.projectId !== request.projectId) {
      return deny(
        'PROJECT_NOT_AUTHORIZED',
        `Grant ${grant.grantId} projectId mismatch`,
        ['projectId'],
      );
    }

    if (grant.opportunityId !== request.opportunityId) {
      return deny(
        'OPPORTUNITY_MISSING_OR_MISMATCH',
        `Grant ${grant.grantId} opportunityId does not strictly match requested opportunity`,
        ['opportunityId'],
      );
    }

    // Strict bot isolation:
    // - If the request runs under a botInstanceId, EVERY grant must be explicitly bound
    //   to that exact botInstanceId (never inheriting a human creator's non-bot grant!).
    // - If a grant is bound to a botInstanceId, the request must match that botInstanceId.
    if (requestedBotInstanceId !== null) {
      if (grant.botInstanceId !== requestedBotInstanceId) {
        return deny(
          'BOT_CREATOR_INHERITANCE_FORBIDDEN',
          `Bot ${requestedBotInstanceId} cannot use grant ${grant.grantId} bound to ${grant.botInstanceId ?? 'human_creator'}`,
          ['botInstanceId', 'inheritsCreatorPrivileges'],
        );
      }
    } else if (grant.botInstanceId !== null) {
      return deny(
        'BOT_INSTANCE_MISMATCH',
        `Grant ${grant.grantId} is scoped to bot ${grant.botInstanceId}`,
        ['botInstanceId'],
      );
    }

    if (grant.purpose !== request.purpose) {
      return deny(
        'PURPOSE_MISMATCH',
        `Grant ${grant.grantId} purpose ${grant.purpose} does not match requested ${request.purpose}`,
        ['purpose'],
      );
    }

    if (grant.destination !== request.destination) {
      return deny(
        'DESTINATION_MISMATCH',
        `Grant ${grant.grantId} destination ${grant.destination} does not match requested ${request.destination}`,
        ['destination'],
      );
    }

    if (grant.policyEpoch !== input.currentPolicyEpoch) {
      return deny(
        'POLICY_EPOCH_MISMATCH',
        `Grant ${grant.grantId} policyEpoch ${grant.policyEpoch} does not match current ${input.currentPolicyEpoch}`,
        ['policyEpoch'],
      );
    }

    if (
      input.currentControlEpoch !== undefined &&
      grant.controlEpoch < input.currentControlEpoch
    ) {
      return deny(
        'CONTROL_EPOCH_STALE',
        `Grant ${grant.grantId} controlEpoch ${grant.controlEpoch} is older than current ${input.currentControlEpoch}`,
        ['controlEpoch'],
      );
    }

    const issuedAtMs = Date.parse(grant.issuedAt);
    const expiresAtMs = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expiresAtMs) || !Number.isFinite(issuedAtMs)) {
      return deny('GRANT_EXPIRED', `Grant ${grant.grantId} has invalid dates`, [
        'expiresAt',
      ]);
    }
    if (expiresAtMs <= issuedAtMs) {
      return deny(
        'GRANT_EXPIRED',
        `Grant ${grant.grantId} expiresAt is not after issuedAt`,
        ['expiresAt'],
      );
    }
    if (nowMs >= expiresAtMs) {
      return deny(
        'GRANT_EXPIRED',
        `Grant ${grant.grantId} expired at ${grant.expiresAt}`,
        ['expiresAt'],
      );
    }
    if (nowMs < issuedAtMs) {
      return deny(
        'GRANT_NOT_YET_VALID',
        `Grant ${grant.grantId} is not valid until ${grant.issuedAt}`,
        ['issuedAt'],
      );
    }

    if (!validFieldList(rawGrant.allowedFields)) {
      return deny('INVALID_GRANT_SCHEMA', 'Grant fields must be explicit, non-blank names', ['allowedFields']);
    }
    // Same-grantee policies intersect. A change of grantee must come from the
    // preceding grantee and stay within the accumulated scope.
    if (previousGrant && grant.granteeActorId !== previousGrant.granteeActorId &&
      (grant.granterActorId !== previousGrant.granteeActorId || expiresAtMs > minExpiresAtMs ||
        grant.allowedFields.some((field) => !intersectedFields?.has(field)))) {
      return deny('DELEGATION_WIDENING_FORBIDDEN', 'Delegated grant must be linked to and bounded by its parent scope', ['grants']);
    }
    previousGrant = grant;

    effectiveNotBeforeMs = Math.max(effectiveNotBeforeMs, issuedAtMs);
    if (expiresAtMs < minExpiresAtMs) {
      minExpiresAtMs = expiresAtMs;
      minExpiresAtIso = grant.expiresAt;
    }

    if (grant.controlEpoch < minControlEpoch) {
      minControlEpoch = grant.controlEpoch;
    }

    const grantFieldSet = new Set(grant.allowedFields);
    if (intersectedFields === null) {
      intersectedFields = grantFieldSet;
    } else {
      const next = new Set<string>();
      for (const f of intersectedFields) {
        if (grantFieldSet.has(f)) {
          next.add(f);
        }
      }
      intersectedFields = next;
    }

    grantIds.push(grant.grantId);
  }

  // Final grant in the chain must explicitly name the acting grantee
  const leafGrant = previousGrant!;
  if (leafGrant.granteeActorId !== actor.actorId) {
    return deny(
      'BOT_CREATOR_INHERITANCE_FORBIDDEN',
      `Leaf grant ${leafGrant.grantId} is granted to ${leafGrant.granteeActorId}, not ${actor.actorId}`,
      ['granteeActorId'],
    );
  }

  if (!intersectedFields || intersectedFields.size === 0) {
    return deny(
      'EMPTY_ALLOWED_FIELDS_INTERSECTION',
      'Intersection of allowedFields across grant chain is empty',
      ['allowedFields'],
    );
  }

  const unauthorizedFields = request.requestedFields.filter(
    (f) => !intersectedFields!.has(f),
  );
  if (unauthorizedFields.length > 0) {
    return deny(
      'FIELD_NOT_AUTHORIZED',
      `Requested field(s) not in authorized intersection: ${unauthorizedFields.join(', ')}`,
      ['allowedFields'],
    );
  }

  const effectiveScope: EffectiveAuthorizationScope = {
    tenantId: request.tenantId,
    projectId: request.projectId,
    opportunityId: request.opportunityId,
    granteeActorId: actor.actorId,
    botInstanceId: requestedBotInstanceId,
    allowedFields: [...new Set(request.requestedFields)].sort(),
    purpose: request.purpose,
    destination: request.destination,
    policyEpoch: input.currentPolicyEpoch,
    controlEpoch: minControlEpoch,
    inheritsCreatorPrivileges: false,
    expiresAt: minExpiresAtIso,
    grantIds,
  };
  scopeNotBeforeMs.set(effectiveScope, effectiveNotBeforeMs);
  if (grantIds.length === 1) {
    Object.freeze(effectiveScope.allowedFields);
    Object.freeze(effectiveScope.grantIds);
    rootScopeGranters.set(Object.freeze(effectiveScope), leafGrant.granterActorId);
  }
  return { allowed: true, effectiveScope };
}

export interface NarrowScopeRequest {
  allowedFields: readonly string[];
  expiresAt: string;
  opportunityId?: string;
}

/**
 * Strictly narrows an effective scope for child delegation.
 * Widening fields, extending expiresAt, or changing opportunityId is rejected.
 */
export function narrowEffectiveScope(
  parent: EffectiveAuthorizationScope,
  narrowing: NarrowScopeRequest,
  now: Date | string = new Date(),
): PolicyIntersectionResult {
  if (parent.inheritsCreatorPrivileges !== false) {
    return deny('BOT_CREATOR_INHERITANCE_FORBIDDEN', 'Parent scope forbids creator privilege inheritance', ['inheritsCreatorPrivileges']);
  }
  const nowMs = parseClockMs(now);
  const parentExpMs = parseTimestampMs(parent.expiresAt);
  const childExpMs = parseTimestampMs(narrowing.expiresAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(parentExpMs) || !Number.isFinite(childExpMs)) {
    return deny('GRANT_EXPIRED', 'Invalid narrowed expiresAt timestamp', [
      'expiresAt',
    ]);
  }
  const notBeforeMs = getScopeNotBeforeMs(parent);
  if (notBeforeMs === undefined) {
    return deny('INVALID_GRANT_SCHEMA', 'Parent scope lacks evaluated grant timestamps', ['issuedAt']);
  }
  if (parentExpMs <= notBeforeMs || childExpMs <= notBeforeMs) {
    return deny('GRANT_EXPIRED', 'Scope has an empty validity window', ['issuedAt', 'expiresAt']);
  }
  if (nowMs < notBeforeMs) {
    return deny('GRANT_NOT_YET_VALID', 'Parent scope is not yet valid', ['issuedAt']);
  }
  if (childExpMs <= nowMs) {
    return deny('GRANT_EXPIRED', 'Narrowed expiresAt is already expired', [
      'expiresAt',
    ]);
  }
  if (childExpMs > parentExpMs) {
    return deny(
      'DELEGATION_WIDENING_FORBIDDEN',
      'Delegation cannot extend expiresAt beyond parent scope',
      ['expiresAt'],
    );
  }

  if (
    narrowing.opportunityId !== undefined &&
    parent.opportunityId !== null &&
    narrowing.opportunityId !== parent.opportunityId
  ) {
    return deny(
      'OPPORTUNITY_MISSING_OR_MISMATCH',
      'Delegation cannot change opportunityId outside parent scope',
      ['opportunityId'],
    );
  }

  const effectiveOpportunityId =
    narrowing.opportunityId ?? parent.opportunityId;
  if (!effectiveOpportunityId) {
    return deny(
      'OPPORTUNITY_MISSING_OR_MISMATCH',
      'Delegated scope must bind to a single explicit opportunityId',
      ['opportunityId'],
    );
  }

  if (!validFieldList(parent.allowedFields) || !validFieldList(narrowing.allowedFields)) {
    return deny('FIELD_NOT_AUTHORIZED', 'Delegation fields must be explicit, non-blank names', ['allowedFields']);
  }
  if (narrowing.allowedFields.length === 0) {
    return deny(
      'EMPTY_ALLOWED_FIELDS_INTERSECTION',
      'Delegation allowedFields cannot be empty',
      ['allowedFields'],
    );
  }
  const parentFields = new Set(parent.allowedFields);
  const widened = narrowing.allowedFields.filter((f) => !parentFields.has(f));
  if (widened.length > 0) {
    return deny(
      'DELEGATION_WIDENING_FORBIDDEN',
      `Delegation attempted to widen allowedFields: ${widened.join(', ')}`,
      ['allowedFields'],
    );
  }

  const effectiveScope: EffectiveAuthorizationScope = {
    ...parent,
    grantIds: [...parent.grantIds],
    opportunityId: effectiveOpportunityId,
    allowedFields: [...new Set(narrowing.allowedFields)].sort(),
    expiresAt: narrowing.expiresAt,
    inheritsCreatorPrivileges: false,
  };
  scopeNotBeforeMs.set(effectiveScope, notBeforeMs);
  return { allowed: true, effectiveScope };
}
