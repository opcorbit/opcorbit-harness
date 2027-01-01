import type { AuthorizationGrant } from '@contracts/authorization';
import {
  computeAuthorizationIntersection,
  mintDelegationToken,
  narrowEffectiveScope,
  verifyDelegationToken,
  type PolicyIntersectionInput,
} from '@/policy';
import { describe, expect, it } from 'vitest';

const NOW = '2026-12-28T12:00:00.000Z';
const ISSUED = '2026-12-28T11:00:00.000Z';
const EXPIRES = '2026-12-28T14:00:00.000Z';
const SHORTER_EXPIRY = '2026-12-28T13:00:00.000Z';
const TENANT = 'tenant_policy';
const PROJECT = 'project_policy';
const OPPORTUNITY = 'opp_policy';
const FIELDS = ['serviceName', 'requiredInputs', 'deliverableScope'];

function grant(overrides: Partial<AuthorizationGrant> = {}): AuthorizationGrant {
  return {
    grantId: 'grant_policy_1',
    tenantId: TENANT,
    projectId: PROJECT,
    opportunityId: OPPORTUNITY,
    granteeActorId: 'actor_review',
    granterActorId: 'actor_owner',
    botInstanceId: null,
    allowedFields: [...FIELDS],
    purpose: 'deliverable_review',
    destination: 'internal_workspace_only',
    policyEpoch: 3,
    controlEpoch: 5,
    inheritsCreatorPrivileges: false,
    issuedAt: ISSUED,
    expiresAt: EXPIRES,
    revokedAt: null,
    ...overrides,
  };
}

function intersectionInput(
  grants: readonly AuthorizationGrant[] = [grant()],
  requestedFields: readonly string[] = [FIELDS[0]!],
): PolicyIntersectionInput {
  return {
    actor: {
      actorId: 'actor_review',
      tenantId: TENANT,
      displayName: 'Review Actor',
      role: 'deliverable_reviewer',
      allowedProjectIds: [PROJECT],
      active: true,
    },
    grants,
    request: {
      tenantId: TENANT,
      projectId: PROJECT,
      opportunityId: OPPORTUNITY,
      requestedFields,
      purpose: 'deliverable_review',
      destination: 'internal_workspace_only',
    },
    currentPolicyEpoch: 3,
    currentControlEpoch: 5,
    now: NOW,
  };
}

function scope() {
  const result = computeAuthorizationIntersection(intersectionInput(undefined, FIELDS));
  if (!result.allowed) throw new Error(result.reasonCode);
  return result.effectiveScope;
}

describe('authorization intersection', () => {
  it('is monotone over seeded, frozen allowlists and gives every revoked grant veto power', () => {
    let seed = 0x6f34ad72;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed >>> 16;
    };
    const fieldsForMask = (mask: number) => FIELDS.filter((_, i) => mask & (1 << i));
    for (let i = 0; i < 64; i++) {
      const parentMask = next() % 7 + 1;
      const extraMask = next() % 7 + 1;
      const requested = Object.freeze(fieldsForMask(next() % 7 + 1));
      const parent = grant({ allowedFields: fieldsForMask(parentMask) });
      const extra = grant({
        grantId: 'grant_policy_2',
        allowedFields: fieldsForMask(extraMask),
        expiresAt: SHORTER_EXPIRY,
      });
      Object.freeze(parent.allowedFields);
      Object.freeze(extra.allowedFields);
      const base = computeAuthorizationIntersection(intersectionInput([parent], requested));
      const combined = Object.freeze([Object.freeze(parent), Object.freeze(extra)]);
      const input = intersectionInput(combined, requested);
      const result = computeAuthorizationIntersection(Object.freeze({
        ...input,
        actor: Object.freeze(input.actor),
        request: Object.freeze(input.request),
      }));
      const expected = requested.every((field) =>
        fieldsForMask(parentMask & extraMask).includes(field));
      expect(result.allowed).toBe(expected);
      if (result.allowed) {
        expect(base.allowed).toBe(true);
        expect(result.effectiveScope.allowedFields).toEqual([...requested].sort());
        expect(result.effectiveScope.expiresAt).toBe(SHORTER_EXPIRY);
      }
      for (const grants of [
        [{ ...parent, revokedAt: ISSUED }, extra],
        [parent, { ...extra, revokedAt: ISSUED }],
      ]) {
        expect(computeAuthorizationIntersection(intersectionInput(grants, requested)))
          .toMatchObject({ allowed: false, reasonCode: 'GRANT_REVOKED' });
      }
    }
  });

  it.each(['unknownField', 'ServiceName', ' serviceName ', 'serviceName\n'])(
    'denies the field variant %j',
    (field) => {
      expect(computeAuthorizationIntersection(intersectionInput(undefined, [field])))
        .toMatchObject({ allowed: false, reasonCode: 'FIELD_NOT_AUTHORIZED' });
    },
  );

  it.each(['unknown_action', 'DELIVERABLE_REVIEW', ' deliverable_review '])(
    'denies the purpose variant %j',
    (purpose) => {
      const input = intersectionInput();
      input.request.purpose = purpose as PolicyIntersectionInput['request']['purpose'];
      expect(computeAuthorizationIntersection(input))
        .toMatchObject({ allowed: false, reasonCode: 'PURPOSE_MISMATCH' });
    },
  );

  it('denies empty inputs, sparse fields, malformed grants and inherited authorization', () => {
    const inherited = Object.create(grant()) as AuthorizationGrant;
    const inheritedActor = intersectionInput();
    inheritedActor.actor = Object.create(inheritedActor.actor) as PolicyIntersectionInput['actor'];
    const sparseFields = Array<string>(1);
    const malformed = null as unknown as AuthorizationGrant;
    for (const input of [
      intersectionInput([]),
      intersectionInput(undefined, []),
      intersectionInput([grant(), grant({ allowedFields: ['otherField'] })]),
      intersectionInput(undefined, sparseFields),
      intersectionInput([malformed]),
      intersectionInput([inherited]),
      inheritedActor,
      Object.create(intersectionInput()) as PolicyIntersectionInput,
      intersectionInput([grant({ allowedFields: ['__proto__'] })], ['__proto__']),
    ]) {
      expect(computeAuthorizationIntersection(input)).toMatchObject({ allowed: false });
    }
  });

  it('keeps an opportunity-bound grant out of a project-only scope', () => {
    const input = intersectionInput();
    input.request = { ...input.request, requireExplicitOpportunity: false, opportunityId: null };
    expect(computeAuthorizationIntersection(input))
      .toMatchObject({ allowed: false, reasonCode: 'OPPORTUNITY_MISSING_OR_MISMATCH' });
    expect(computeAuthorizationIntersection({ ...input, grants: [grant({ opportunityId: null })] }))
      .toMatchObject({ allowed: true, effectiveScope: { opportunityId: null } });
  });

  it('requires linked and non-expanding grants across actors', () => {
    const parent = grant({
      granteeActorId: 'actor_parent',
      allowedFields: [FIELDS[0]!],
      expiresAt: SHORTER_EXPIRY,
    });
    const child = grant({
      grantId: 'grant_policy_2',
      granterActorId: 'actor_parent',
      allowedFields: [FIELDS[0]!],
      expiresAt: SHORTER_EXPIRY,
    });
    expect(computeAuthorizationIntersection(intersectionInput([parent, child])))
      .toMatchObject({ allowed: true });
    for (const alteredChild of [
      { ...child, granterActorId: 'actor_unrelated' },
      { ...child, allowedFields: FIELDS },
      { ...child, expiresAt: EXPIRES },
    ]) {
      expect(computeAuthorizationIntersection(intersectionInput([parent, alteredChild])))
        .toMatchObject({ allowed: false, reasonCode: 'DELEGATION_WIDENING_FORBIDDEN' });
    }
  });

  it('caps authorization at eight grants including the root', () => {
    const grants = Array.from({ length: 9 }, (_, i) => grant({ grantId: `grant_policy_${i}` }));
    expect(computeAuthorizationIntersection(intersectionInput(grants.slice(0, 8))))
      .toMatchObject({ allowed: true });
    expect(computeAuthorizationIntersection(intersectionInput(grants)))
      .toMatchObject({ allowed: false, reasonCode: 'DELEGATION_CHAIN_TOO_DEEP' });
  });
});

describe('scoped delegation', () => {
  const signingSecret = Buffer.alloc(32, 7);
  const tokenInput = () => ({
    effectiveScope: scope(),
    runId: 'run_policy_1',
    granterActorId: 'actor_owner',
    allowedTools: ['evidence.read', 'evidence.list'],
    tokenId: 'token_policy_1',
    signingSecret,
    now: NOW,
  });
  const verifyContext = {
    signingSecret,
    tenantId: TENANT,
    projectId: PROJECT,
    opportunityId: OPPORTUNITY,
    currentPolicyEpoch: 3,
    currentControlEpoch: 5,
    now: NOW,
  };

  it('rejects invalid parent deadlines, invalid clocks and sparse narrowing', () => {
    const parent = scope();
    const narrowing = { allowedFields: [FIELDS[0]!], expiresAt: SHORTER_EXPIRY };
    expect(narrowEffectiveScope({ ...parent, expiresAt: 'invalid' }, narrowing, NOW))
      .toMatchObject({ allowed: false, reasonCode: 'GRANT_EXPIRED' });
    expect(narrowEffectiveScope(parent, narrowing, new Date(Number.NaN)))
      .toMatchObject({ allowed: false, reasonCode: 'GRANT_EXPIRED' });
    expect(narrowEffectiveScope(parent, { ...narrowing, allowedFields: Array<string>(1) }, NOW))
      .toMatchObject({ allowed: false });
    expect(narrowEffectiveScope(
      { ...parent, inheritsCreatorPrivileges: true } as unknown as typeof parent, narrowing, NOW,
    )).toMatchObject({ allowed: false, reasonCode: 'BOT_CREATOR_INHERITANCE_FORBIDDEN' });
  });

  it('enforces token validity windows, exact tools and valid current epochs', () => {
    const { token } = mintDelegationToken(tokenInput());
    expect(verifyDelegationToken(token, { ...verifyContext, requiredTool: 'evidence.read' }))
      .toMatchObject({ valid: true });
    expect(verifyDelegationToken(token, { ...verifyContext, now: ISSUED }))
      .toMatchObject({ valid: false, code: 'TOKEN_NOT_YET_VALID' });
    expect(verifyDelegationToken(token, { ...verifyContext, now: EXPIRES }))
      .toMatchObject({ valid: false, code: 'TOKEN_EXPIRED' });
    expect(verifyDelegationToken(token, { ...verifyContext, currentControlEpoch: Number.NaN }))
      .toMatchObject({ valid: false, code: 'CONTROL_EPOCH_STALE' });
    for (const tool of ['evidence.remove', 'Evidence.read', 'evidence.read ']) {
      expect(verifyDelegationToken(token, { ...verifyContext, requiredTool: tool }))
        .toMatchObject({ valid: false, code: 'TOOL_NOT_ALLOWED' });
    }
    expect(() => mintDelegationToken({ ...tokenInput(), allowedTools: [' '] })).toThrow();
  });

  it('only mints a child within its verified parent rights and maximum depth', () => {
    const root = mintDelegationToken(tokenInput());
    const childInput = {
      ...tokenInput(),
      parentToken: root.token,
      granterActorId: root.payload.granteeActorId,
      allowedTools: ['evidence.read'],
      allowedFields: [FIELDS[0]!],
      expiresAt: SHORTER_EXPIRY,
    };
    const child = mintDelegationToken(childInput);
    expect(verifyDelegationToken(child.token, verifyContext)).toMatchObject({
      valid: true,
      payload: { delegationDepth: 2, allowedTools: ['evidence.read'], allowedFields: [FIELDS[0]!] },
    });
    for (const overrides of [
      { allowedTools: ['evidence.read', 'evidence.list'] },
      { allowedFields: [FIELDS[1]!] },
      { expiresAt: EXPIRES },
      { runId: 'run_policy_2' },
      { granterActorId: 'actor_unrelated' },
      { parentToken: child.token.slice(0, -1) },
    ]) {
      expect(() => mintDelegationToken({ ...childInput, parentToken: child.token, ...overrides }))
        .toThrow(/parent/i);
    }

    let parent = child;
    for (let depth = 3; depth <= 8; depth++) {
      parent = mintDelegationToken({ ...childInput, parentToken: parent.token });
      expect(parent.payload.delegationDepth).toBe(depth);
    }
    expect(() => mintDelegationToken({ ...childInput, parentToken: parent.token })).toThrow(/depth/i);
  });
});
