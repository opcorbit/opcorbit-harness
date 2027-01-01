import type { AuthorizationGrant } from '@contracts/authorization';
import {
  computeAuthorizationIntersection,
  evaluateSmeSeparationOfDuties,
  mintDelegationToken,
  narrowEffectiveScope,
  verifyDelegationToken,
  type EffectiveAuthorizationScope,
  type EvaluateSmeSodInput,
  type MintDelegationTokenInput,
  type PolicyIntersectionInput,
} from '@/policy';
import { describe, expect, it, vi } from 'vitest';

const NOW = '2026-12-28T12:00:00.000Z';
const GRANT: AuthorizationGrant = {
  grantId: 'grant_review_root',
  tenantId: 'tenant_review',
  projectId: 'project_review',
  opportunityId: 'opp_review',
  granteeActorId: 'actor_runner',
  granterActorId: 'actor_issuer',
  botInstanceId: null,
  allowedFields: ['evidence'],
  purpose: 'deliverable_review',
  destination: 'internal_workspace_only',
  policyEpoch: 4,
  controlEpoch: 8,
  inheritsCreatorPrivileges: false,
  issuedAt: '2026-12-28T11:00:00.000Z',
  expiresAt: new Date(Date.parse(NOW) + 3_600_000).toISOString(),
  revokedAt: null,
};

function intersectionInput(
  grants: readonly AuthorizationGrant[] = [GRANT],
  requestedFields: readonly string[] = GRANT.allowedFields,
): PolicyIntersectionInput {
  return {
    actor: {
      actorId: GRANT.granteeActorId,
      tenantId: GRANT.tenantId,
      displayName: 'Review runner',
      role: 'deliverable_reviewer',
      allowedProjectIds: [GRANT.projectId],
      active: true,
    },
    grants,
    request: {
      tenantId: GRANT.tenantId,
      projectId: GRANT.projectId,
      opportunityId: GRANT.opportunityId,
      purpose: GRANT.purpose,
      destination: GRANT.destination,
      requestedFields,
    },
    currentPolicyEpoch: GRANT.policyEpoch,
    currentControlEpoch: GRANT.controlEpoch,
    now: NOW,
  };
}

function mintInput(grants: readonly AuthorizationGrant[] = [GRANT]): MintDelegationTokenInput {
  const result = computeAuthorizationIntersection(intersectionInput(grants));
  if (!result.allowed) throw new Error(result.reasonCode);
  return {
    effectiveScope: result.effectiveScope,
    runId: 'run_review_r1',
    tokenId: 'token_review_root',
    granterActorId: GRANT.granterActorId,
    allowedTools: ['evidence.read'],
    signingSecret: Buffer.alloc(32, 11),
    now: NOW,
  };
}

function childInput(): MintDelegationTokenInput {
  const input = mintInput();
  const parent = mintDelegationToken(input);
  return {
    ...input,
    tokenId: 'token_review_child',
    granterActorId: parent.payload.granteeActorId,
    parentToken: parent.token,
  };
}

function approval(): EvaluateSmeSodInput {
  return {
    approverActorId: 'actor_issuer',
    reviewerActorId: 'actor_runner',
    smeSinglePersonModeEnabled: false,
    singlePersonModeOptInAt: null,
    stage1Confirmation: {
      confirmationId: 'confirm_1',
      actorId: 'actor_issuer',
      stage: 1,
      actionSummary: 'Approve evidence',
      confirmedAt: '2026-12-28T11:58:00.000Z',
    },
    stage2Confirmation: {
      confirmationId: 'confirm_2',
      actorId: 'actor_runner',
      stage: 2,
      actionSummary: '复核交付材料 Review evidence',
      confirmedAt: '2026-12-28T11:59:00.000Z',
    },
  };
}

describe('R1 delegation authority', () => {
  it('mints a depth-one token only from an evaluated single grant and its issuer', () => {
    const root = mintInput();
    expect(mintDelegationToken(root).payload.delegationDepth).toBe(1);
    const multiGrant = mintInput([GRANT, { ...GRANT, grantId: 'grant_review_second' }]);
    expect(() => mintDelegationToken(multiGrant)).toThrow(/parent/i);
    expect(() => mintDelegationToken({
      ...multiGrant,
      effectiveScope: { ...multiGrant.effectiveScope, grantIds: [GRANT.grantId] },
    })).toThrow(/parent/i);
    expect(() => mintDelegationToken({ ...root, granterActorId: GRANT.granteeActorId })).toThrow(/parent/i);
    expect(() => mintDelegationToken({
      ...root,
      effectiveScope: {
        ...root.effectiveScope,
        grantIds: Array.from({ length: 9 }, (_, index) => `grant_review_${index}`),
      },
    })).toThrow(/depth/i);
  });

  it.each(['', ' ', '\u200b', undefined])('rejects an explicitly invalid parent %j', (parentToken) => {
    expect(() => mintDelegationToken({ ...mintInput(), parentToken })).toThrow(/parent/i);
  });

  it.each([new Error('revoked'), 'heartbeat expired'])('denies root mint when the control plane throws %s', (reason) => {
    const check = vi.fn(() => { throw reason; });
    expect(() => mintDelegationToken({ ...mintInput(), assertNotRevokedSync: check }))
      .toThrow(/REVOKED_BY_CONTROL_PLANE/);
    expect(check).toHaveBeenCalledExactlyOnceWith('tenant_review:opp_review', GRANT.controlEpoch);
  });

  it('checks the root scope epoch even when the current epoch is lower', () => {
    const check = vi.fn();
    const root = mintDelegationToken({
      ...mintInput(),
      currentControlEpoch: GRANT.controlEpoch - 1,
      assertNotRevokedSync: check,
    });
    expect(root.payload.delegationDepth).toBe(1);
    expect(check).toHaveBeenCalledExactlyOnceWith('tenant_review:opp_review', GRANT.controlEpoch);
  });

  it('rejects a stale root scope before consulting the control plane', () => {
    const check = vi.fn();
    expect(() => mintDelegationToken({
      ...mintInput(),
      currentControlEpoch: GRANT.controlEpoch + 1,
      assertNotRevokedSync: check,
    })).toThrow(/stale control epoch/);
    expect(check).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'heartbeat expired'])('denies parent authority when the control plane reports %s', (reason) => {
    const input = childInput();
    const check = vi.fn(() => { throw new Error(reason); });
    expect(() => mintDelegationToken({ ...input, assertNotRevokedSync: check }))
      .toThrow(/REVOKED_BY_CONTROL_PLANE/);
    expect(check).toHaveBeenCalledExactlyOnceWith('tenant_review:opp_review', GRANT.controlEpoch);
  });

  it('checks the current epoch for both root authority and a parent token', () => {
    const root = mintInput();
    expect(() => mintDelegationToken({ ...root, currentControlEpoch: 9 })).toThrow(/epoch/i);

    const child = childInput();
    const currentScope = mintInput([{ ...GRANT, controlEpoch: 9 }]).effectiveScope;
    const check = vi.fn();
    expect(() => mintDelegationToken({
      ...child,
      effectiveScope: currentScope,
      currentControlEpoch: 9,
      assertNotRevokedSync: check,
    })).toThrow(/CONTROL_EPOCH_STALE/);
    expect(check).not.toHaveBeenCalled();

    expect(mintDelegationToken({
      ...child,
      currentControlEpoch: 8,
      assertNotRevokedSync: check,
    }).payload.delegationDepth).toBe(2);
    expect(check).toHaveBeenCalledExactlyOnceWith('tenant_review:opp_review', GRANT.controlEpoch);
  });
});

describe('R1 policy text', () => {
  it.each(Object.getOwnPropertyNames(Object.prototype))('rejects the prototype field %s', (field) => {
    expect(computeAuthorizationIntersection(intersectionInput([
      { ...GRANT, allowedFields: [field] },
    ], [field]))).toMatchObject({ allowed: false, reasonCode: 'FIELD_NOT_AUTHORIZED' });
    expect(computeAuthorizationIntersection(intersectionInput([
      { ...GRANT, allowedFields: ['evidence', field] },
    ]))).toMatchObject({ allowed: false, reasonCode: 'INVALID_GRANT_SCHEMA' });
  });

  const invisibleCharacters = ['\u0000', '\u007f', '\u200b', '\u200c', '\u200d', '\u2060', '\u0085', '\u00a0'];

  it.each(invisibleCharacters)('rejects an invisible field name %j', (character) => {
    const field = `evidence${character}`;
    expect(computeAuthorizationIntersection(intersectionInput([
      { ...GRANT, allowedFields: [field] },
    ], [field]))).toMatchObject({ allowed: false, reasonCode: 'FIELD_NOT_AUTHORIZED' });
  });

  it.each(invisibleCharacters)('rejects an invisible tool name %j', (character) => {
    expect(() => mintDelegationToken({ ...mintInput(), allowedTools: [character] })).toThrow();
    expect(() => mintDelegationToken({
      ...mintInput(),
      allowedTools: [`evidence.read${character}`],
    })).toThrow();
  });

  it.each(invisibleCharacters)('rejects an invisible confirmation ID variant %j', (character) => {
    const input = approval();
    input.stage2Confirmation.confirmationId = `confirm_1${character}`;
    expect(evaluateSmeSeparationOfDuties(input))
      .toMatchObject({ allowed: false, code: 'CONFIRMATIONS_NOT_INDEPENDENT' });
  });

  it.each(invisibleCharacters)('rejects an invisible action summary %j', (character) => {
    const input = approval();
    expect(evaluateSmeSeparationOfDuties(input)).toMatchObject({ allowed: true });
    for (const summary of [character, `Review${character} evidence`]) {
      input.stage2Confirmation.actionSummary = summary;
      expect(evaluateSmeSeparationOfDuties(input))
        .toMatchObject({ allowed: false, code: 'INVALID_CONFIRMATION_STAGES' });
    }
  });

  it('rejects canonically equivalent Unicode confirmation IDs', () => {
    const input = approval();
    input.stage1Confirmation.confirmationId = 'confirm_é';
    input.stage2Confirmation.confirmationId = 'confirm_e\u0301';
    expect(evaluateSmeSeparationOfDuties(input))
      .toMatchObject({ allowed: false, code: 'CONFIRMATIONS_NOT_INDEPENDENT' });
  });
});

function evaluatedScope(grants: AuthorizationGrant[], now: string | Date) {
  const result = computeAuthorizationIntersection({ ...intersectionInput(grants), now });
  if (!result.allowed) throw new Error(result.reasonCode);
  return result.effectiveScope;
}

function narrow(scope: EffectiveAuthorizationScope, now: string | Date) {
  return narrowEffectiveScope(scope, { allowedFields: scope.allowedFields, expiresAt: scope.expiresAt }, now);
}

describe('S1-SCOPE-START', () => {
  const start = GRANT.issuedAt;
  const before = new Date(Date.parse(start) - 1);
  const later = new Date(Date.parse(start) + 1_800_000);
  const denied = { allowed: false, reasonCode: 'GRANT_NOT_YET_VALID' };

  it('includes the grant start but rejects narrowing one millisecond earlier', () => {
    const scope = evaluatedScope([GRANT], start);
    expect(narrow(scope, start).allowed).toBe(true);
    expect(computeAuthorizationIntersection({ ...intersectionInput(), now: before })).toMatchObject(denied);
    expect(narrow(scope, before)).toMatchObject(denied);
  });

  it('rejects root and child mint before the grant start, prior to revocation checks', () => {
    const input = { ...mintInput(), effectiveScope: evaluatedScope([GRANT], start), now: start };
    const parent = mintDelegationToken(input);
    expect(parent.payload.issuedAt).toBe(start);
    const check = vi.fn();
    for (const options of [input, { ...input, parentToken: parent.token, granterActorId: GRANT.granteeActorId }]) {
      expect(() => mintDelegationToken({ ...options, now: before, assertNotRevokedSync: check }))
        .toThrow(/GRANT_NOT_YET_VALID/);
    }
    expect(check).not.toHaveBeenCalled();
  });

  it('preserves the grant start through repeated narrowing without using the narrowing time', () => {
    const first = narrow(evaluatedScope([GRANT], start), later);
    if (!first.allowed) throw new Error(first.reasonCode);
    expect(narrow(first.effectiveScope, start).allowed).toBe(true);
    expect(narrow(first.effectiveScope, before)).toMatchObject(denied);
    expect(() => mintDelegationToken({ ...mintInput(), effectiveScope: first.effectiveScope, now: before }))
      .toThrow(/GRANT_NOT_YET_VALID/);
  });

  it('uses the latest grant start regardless of chain order, even with an older valid parent token', () => {
    const second = { ...GRANT, grantId: 'grant_review_later', issuedAt: later.toISOString() };
    const parent = mintDelegationToken({ ...mintInput(), now: start });
    for (const grants of [[GRANT, second], [second, GRANT]]) {
      const effectiveScope = evaluatedScope(grants, later);
      expect(narrow(effectiveScope, start)).toMatchObject(denied);
      const child = {
        ...mintInput(), effectiveScope, parentToken: parent.token, granterActorId: GRANT.granteeActorId,
      };
      expect(() => mintDelegationToken({ ...child, now: start })).toThrow(/GRANT_NOT_YET_VALID/);
      expect(mintDelegationToken({ ...child, now: later }).payload.delegationDepth).toBe(2);
    }
  });

  it('still enforces the later issuance of a parent token', () => {
    expect(() => mintDelegationToken({ ...childInput(), now: start })).toThrow(/TOKEN_NOT_YET_VALID/);
  });

  it('denies an empty interval even if the clock is before both bounds', () => {
    const scope = evaluatedScope([GRANT], start);
    expect(narrowEffectiveScope(scope, { allowedFields: scope.allowedFields, expiresAt: start }, before))
      .toMatchObject({ allowed: false, reasonCode: 'GRANT_EXPIRED' });
  });
});

describe('S1-MINT-CLOCK', () => {
  const marchNow = '2026-03-02T12:00:00.000Z';
  const grantAt = (now: string) => ({
    ...GRANT,
    issuedAt: new Date(Date.parse(now) - 3_600_000).toISOString(),
    expiresAt: new Date(Date.parse(now) + 3_600_000).toISOString(),
  });
  const context = {
    signingSecret: Buffer.alloc(32, 11),
    tenantId: GRANT.tenantId, projectId: GRANT.projectId, opportunityId: 'opp_review',
    currentControlEpoch: GRANT.controlEpoch, currentPolicyEpoch: GRANT.policyEpoch,
  };

  it.each([
    ['2026-02-30T12:00:00.000Z', marchNow],
    ['2025-02-29T12:00:00.000Z', '2025-03-01T12:00:00.000Z'],
    ['2026-04-31T12:00:00.000Z', '2026-05-01T12:00:00.000Z'],
  ] as const)('rejects %s at all four entry points even when its rollover would be in scope', (now, valid) => {
    const grant = grantAt(valid);
    const effectiveScope = evaluatedScope([grant], valid);
    const input = { ...mintInput(), effectiveScope, now: valid };
    const { token } = mintDelegationToken(input);
    expect(verifyDelegationToken(token, { ...context, now: valid }).valid).toBe(true);
    expect(computeAuthorizationIntersection({ ...intersectionInput([grant]), now }).allowed).toBe(false);
    expect(narrow(effectiveScope, now).allowed).toBe(false);
    expect(verifyDelegationToken(token, { ...context, now }).valid).toBe(false);
    const check = vi.fn();
    expect(() => mintDelegationToken({ ...input, now, assertNotRevokedSync: check })).toThrow(/invalid.*clock/i);
    expect(check).not.toHaveBeenCalled();
  });

  it('rejects malformed clock components and invalid Date objects before minting', () => {
    const input = mintInput();
    for (const now of [
      '', new Date(NaN), '2026-00-01T00:00:00Z', '2026-13-01T00:00:00Z',
      '2026-01-00T00:00:00Z', '2026-01-32T00:00:00Z', '2026-12-28T24:00:00Z',
      '2026-12-28T12:60:00Z', '2026-12-28T12:00:60Z', '2026-12-28T12:00:00+24:00',
      '2026-12-28T12:00:00-00:60', '2026-12-28T12:00:00', '2026-12-28T12:00:00+0800',
    ]) {
      expect(() => mintDelegationToken({ ...input, now })).toThrow(/invalid.*clock/i);
    }
  });

  it.each(['2028-02-29T12:00:00Z', '2028-02-29T20:00:00.000123+08:00', '2028-02-29T07:00:00-05:00'])(
    'accepts valid leap-day clocks and offsets at every boundary: %s', (now) => {
      const grant = grantAt(now);
      const effectiveScope = evaluatedScope([grant], now);
      expect(narrow(effectiveScope, now).allowed).toBe(true);
      const minted = mintDelegationToken({ ...mintInput(), effectiveScope, now });
      expect(minted.payload.issuedAt).toBe('2028-02-29T12:00:00.000Z');
      expect(verifyDelegationToken(minted.token, { ...context, now }).valid).toBe(true);
    },
  );

  it('validates grant and narrowed expiry offsets before signing', () => {
    const expiresAt = grantAt(marchNow).expiresAt.replace('Z', '+00:00');
    const grant = { ...GRANT, issuedAt: '2026-03-02T06:00:00-05:00', expiresAt };
    const effectiveScope = evaluatedScope([grant], marchNow);
    const input = { ...mintInput(), effectiveScope, now: marchNow, expiresAt };
    const minted = mintDelegationToken(input);
    expect(verifyDelegationToken(minted.token, { ...context, now: marchNow }).valid).toBe(true);
    const invalid = '2026-02-30T12:30:00Z';
    expect(() => mintDelegationToken({ ...input, expiresAt: invalid })).toThrow(/GRANT_EXPIRED/);
    expect(computeAuthorizationIntersection({
      ...intersectionInput([{ ...grant, expiresAt: invalid }]), now: marchNow,
    }).allowed).toBe(false);
  });
});

describe('policy timestamp consistency', () => {
  it('does not silently remove the grant start when scope provenance is lost', () => {
    const input = childInput();
    const copy = { ...input.effectiveScope };
    expect(narrow(copy, NOW)).toMatchObject({ allowed: false, reasonCode: 'INVALID_GRANT_SCHEMA' });
    expect(() => mintDelegationToken({ ...input, effectiveScope: copy })).toThrow(/INVALID_GRANT_SCHEMA/);
  });

  it('rejects a rolled-over confirmation and records equivalent offset timestamps in UTC', () => {
    const input = approval();
    input.stage1Confirmation.confirmedAt = '2026-02-30T12:00:00Z';
    expect(evaluateSmeSeparationOfDuties(input)).toMatchObject({
      allowed: false, code: 'CONFIRMATIONS_NOT_SEQUENTIAL',
    });
    input.stage1Confirmation.confirmedAt = '2026-12-28T19:58:00+08:00';
    expect(evaluateSmeSeparationOfDuties(input)).toMatchObject({
      allowed: true, record: { confirmationStage1At: '2026-12-28T11:58:00.000Z' },
    });
  });
});
