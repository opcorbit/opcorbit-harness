import {
  ActorIdSchema,
  AuthorizationDestinationSchema,
  AuthorizationGrantSchema,
  AuthorizationPurposeSchema,
  EpochSchema,
  IsoTimestampSchema,
  ProjectIdSchema,
  TenantIdSchema,
  type Actor,
  type AuthorizationGrant,
} from '@contracts/index';
import type { z } from 'zod';

export type AuthorizationPurpose = z.infer<typeof AuthorizationPurposeSchema>;
export type AuthorizationDestination = z.infer<
  typeof AuthorizationDestinationSchema
>;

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

function parseTimestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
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
  const nowMs = parseTimestampMs(input.now ?? new Date());
  if (!Number.isFinite(nowMs)) {
    return deny('GRANT_EXPIRED', 'Invalid evaluation clock timestamp', [
      'expiresAt',
    ]);
  }

  const requireExplicitOpportunity =
    input.request.requireExplicitOpportunity ?? true;

  if (!input.actor.active) {
    return deny(
      'ACTOR_INACTIVE',
      `Actor ${input.actor.actorId} is inactive`,
      ['actor'],
    );
  }

  if (
    !TenantIdSchema.safeParse(input.request.tenantId).success ||
    !ProjectIdSchema.safeParse(input.request.projectId).success ||
    !ActorIdSchema.safeParse(input.actor.actorId).success ||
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
    !AuthorizationPurposeSchema.safeParse(input.request.purpose).success
  ) {
    return deny('PURPOSE_MISMATCH', 'Invalid authorization purpose', [
      'purpose',
    ]);
  }

  if (
    !AuthorizationDestinationSchema.safeParse(input.request.destination).success
  ) {
    return deny('DESTINATION_MISMATCH', 'Invalid authorization destination', [
      'destination',
    ]);
  }

  if (input.actor.tenantId !== input.request.tenantId) {
    return deny(
      'TENANT_MISMATCH',
      'Actor tenantId does not match requested tenantId',
      ['tenantId'],
    );
  }

  if (!input.actor.allowedProjectIds.includes(input.request.projectId)) {
    return deny(
      'PROJECT_NOT_AUTHORIZED',
      'Actor is not authorized for requested projectId',
      ['projectId'],
    );
  }

  if (requireExplicitOpportunity && !input.request.opportunityId) {
    return deny(
      'OPPORTUNITY_MISSING_OR_MISMATCH',
      'Explicit opportunityId is required for authorization intersection',
      ['opportunityId'],
    );
  }

  if (!input.grants || input.grants.length === 0) {
    return deny(
      'EMPTY_GRANT_CHAIN',
      'At least one explicit authorization grant is required; implicit creator privileges are forbidden',
      ['grants'],
    );
  }

  if (
    !input.request.requestedFields ||
    input.request.requestedFields.length === 0
  ) {
    return deny(
      'EMPTY_ALLOWED_FIELDS_INTERSECTION',
      'Requested fields list cannot be empty',
      ['allowedFields'],
    );
  }

  let intersectedFields: Set<string> | null = null;
  let minExpiresAtMs = Number.POSITIVE_INFINITY;
  let minExpiresAtIso = '';
  let minControlEpoch = Number.POSITIVE_INFINITY;
  const grantIds: string[] = [];
  const requestedBotInstanceId = input.request.botInstanceId ?? null;

  for (const rawGrant of input.grants) {
    // Explicit runtime guard before Zod parse so tampered creator inheritance
    // surfaces the dedicated denial code.
    if ((rawGrant as { inheritsCreatorPrivileges?: unknown }).inheritsCreatorPrivileges !== false) {
      return deny(
        'BOT_CREATOR_INHERITANCE_FORBIDDEN',
        'Bot/delegated grant MUST set inheritsCreatorPrivileges=false; creator privilege inheritance is strictly forbidden',
        ['inheritsCreatorPrivileges'],
      );
    }

    const parsed = AuthorizationGrantSchema.safeParse(rawGrant);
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

    if (grant.tenantId !== input.request.tenantId) {
      return deny(
        'TENANT_MISMATCH',
        `Grant ${grant.grantId} tenantId mismatch`,
        ['tenantId'],
      );
    }

    if (grant.projectId !== input.request.projectId) {
      return deny(
        'PROJECT_NOT_AUTHORIZED',
        `Grant ${grant.grantId} projectId mismatch`,
        ['projectId'],
      );
    }

    if (requireExplicitOpportunity) {
      if (
        grant.opportunityId === null ||
        grant.opportunityId !== input.request.opportunityId
      ) {
        return deny(
          'OPPORTUNITY_MISSING_OR_MISMATCH',
          `Grant ${grant.grantId} opportunityId does not strictly match requested opportunity`,
          ['opportunityId'],
        );
      }
    } else if (
      input.request.opportunityId !== null &&
      grant.opportunityId !== input.request.opportunityId
    ) {
      return deny(
        'OPPORTUNITY_MISSING_OR_MISMATCH',
        `Grant ${grant.grantId} opportunityId mismatch`,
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

    // Verify grantee matches actor on leaf/all grants when single-hop, or verify
    // the final grant in a delegation chain targets the acting user.
    if (grant.purpose !== input.request.purpose) {
      return deny(
        'PURPOSE_MISMATCH',
        `Grant ${grant.grantId} purpose ${grant.purpose} does not match requested ${input.request.purpose}`,
        ['purpose'],
      );
    }

    if (grant.destination !== input.request.destination) {
      return deny(
        'DESTINATION_MISMATCH',
        `Grant ${grant.grantId} destination ${grant.destination} does not match requested ${input.request.destination}`,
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
  const leafGrant = input.grants[input.grants.length - 1]!;
  if (leafGrant.granteeActorId !== input.actor.actorId) {
    return deny(
      'BOT_CREATOR_INHERITANCE_FORBIDDEN',
      `Leaf grant ${leafGrant.grantId} is granted to ${leafGrant.granteeActorId}, not ${input.actor.actorId}`,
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

  const unauthorizedFields = input.request.requestedFields.filter(
    (f) => !intersectedFields!.has(f),
  );
  if (unauthorizedFields.length > 0) {
    return deny(
      'FIELD_NOT_AUTHORIZED',
      `Requested field(s) not in authorized intersection: ${unauthorizedFields.join(', ')}`,
      ['allowedFields'],
    );
  }

  const effectiveAllowedFields = [...new Set(input.request.requestedFields)].sort();

  return {
    allowed: true,
    effectiveScope: {
      tenantId: input.request.tenantId,
      projectId: input.request.projectId,
      opportunityId: input.request.opportunityId,
      granteeActorId: input.actor.actorId,
      botInstanceId: requestedBotInstanceId,
      allowedFields: effectiveAllowedFields,
      purpose: input.request.purpose,
      destination: input.request.destination,
      policyEpoch: input.currentPolicyEpoch,
      controlEpoch: minControlEpoch,
      inheritsCreatorPrivileges: false,
      expiresAt: minExpiresAtIso,
      grantIds,
    },
  };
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
  const nowMs = parseTimestampMs(now);
  if (!IsoTimestampSchema.safeParse(narrowing.expiresAt).success) {
    return deny('GRANT_EXPIRED', 'Invalid narrowed expiresAt timestamp', [
      'expiresAt',
    ]);
  }
  const parentExpMs = Date.parse(parent.expiresAt);
  const childExpMs = Date.parse(narrowing.expiresAt);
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

  const parentFields = new Set(parent.allowedFields);
  if (narrowing.allowedFields.length === 0) {
    return deny(
      'EMPTY_ALLOWED_FIELDS_INTERSECTION',
      'Delegation allowedFields cannot be empty',
      ['allowedFields'],
    );
  }
  const widened = narrowing.allowedFields.filter((f) => !parentFields.has(f));
  if (widened.length > 0) {
    return deny(
      'DELEGATION_WIDENING_FORBIDDEN',
      `Delegation attempted to widen allowedFields: ${widened.join(', ')}`,
      ['allowedFields'],
    );
  }

  return {
    allowed: true,
    effectiveScope: {
      ...parent,
      opportunityId: effectiveOpportunityId,
      allowedFields: [...new Set(narrowing.allowedFields)].sort(),
      expiresAt: narrowing.expiresAt,
      inheritsCreatorPrivileges: false,
    },
  };
}
