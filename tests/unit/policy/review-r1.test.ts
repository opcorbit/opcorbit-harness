import type { AuthorizationGrant } from '@contracts/authorization';
import {
  computeAuthorizationIntersection,
  evaluateSmeSeparationOfDuties,
  mintDelegationToken,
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
