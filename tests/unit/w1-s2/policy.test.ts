import { performance } from 'node:perf_hooks';
import {
  UniformNotFoundErrorSchema,
  type Actor,
  type AuthorizationGrant,
} from '@contracts/index';
import { describe, expect, it } from 'vitest';
import {
  computeAuthorizationIntersection,
  evaluateSmeSeparationOfDuties,
  mintDelegationToken,
  narrowEffectiveScope,
  resolveAuthorizedOrUniformNotFound,
  toUniformNotFound,
  verifyDelegationToken,
} from '@/policy';

const SIGNING_SECRET = 'opcorbit-test-signing-secret-32bytes-minimum-key!!';

const BASE_NOW = '2026-12-27T12:00:00.000Z';
const ISSUED_AT = '2026-12-27T11:00:00.000Z';
const EXPIRES_AT = '2026-12-27T15:00:00.000Z';
const EARLIER_EXPIRES_AT = '2026-12-27T13:30:00.000Z';

const OPERATOR_ACTOR: Actor = {
  actorId: 'operator_a',
  tenantId: 'tenant_synth_001',
  displayName: 'Synthetic Operator A',
  role: 'operator',
  allowedProjectIds: ['proj_alpha', 'proj_beta'],
  active: true,
};

function makeGrant(
  overrides: Partial<AuthorizationGrant> = {},
): AuthorizationGrant {
  return {
    grantId: 'grant_000001',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_alpha',
    opportunityId: 'opp_alpha_001',
    granteeActorId: 'operator_a',
    granterActorId: 'approver_a',
    botInstanceId: null,
    allowedFields: ['serviceName', 'requiredInputs', 'deliverableScope'],
    purpose: 'opportunity_verify_03',
    destination: 'internal_workspace_only',
    policyEpoch: 3,
    controlEpoch: 5,
    inheritsCreatorPrivileges: false,
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    revokedAt: null,
    ...overrides,
  };
}

describe('Role P — Policy Intersection, Delegation, G05 Uniform 404 & G06 SME SoD', () => {
  describe('computeAuthorizationIntersection', () => {
    it('computes strict intersection across multi-grant chains (fields & earliest expiresAt)', () => {
      const parentGrant = makeGrant({
        grantId: 'grant_parent_01',
        allowedFields: [
          'serviceName',
          'requiredInputs',
          'deliverableScope',
          'pricingNotes',
        ],
        expiresAt: EXPIRES_AT,
        controlEpoch: 6,
      });
      const childGrant = makeGrant({
        grantId: 'grant_child_02',
        allowedFields: ['serviceName', 'deliverableScope'],
        expiresAt: EARLIER_EXPIRES_AT,
        controlEpoch: 5,
      });

      const res = computeAuthorizationIntersection({
        actor: OPERATOR_ACTOR,
        grants: [parentGrant, childGrant],
        request: {
          tenantId: 'tenant_synth_001',
          projectId: 'proj_alpha',
          opportunityId: 'opp_alpha_001',
          requestedFields: ['deliverableScope', 'serviceName'],
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
        },
        currentPolicyEpoch: 3,
        currentControlEpoch: 5,
        now: BASE_NOW,
      });

      expect(res.allowed).toBe(true);
      if (res.allowed) {
        expect(res.effectiveScope.allowedFields).toEqual([
          'deliverableScope',
          'serviceName',
        ]);
        expect(res.effectiveScope.expiresAt).toBe(EARLIER_EXPIRES_AT);
        expect(res.effectiveScope.controlEpoch).toBe(5);
        expect(res.effectiveScope.inheritsCreatorPrivileges).toBe(false);
        expect(res.effectiveScope.grantIds).toEqual([
          'grant_parent_01',
          'grant_child_02',
        ]);
      }

      // Requesting a field present in parent but dropped in child must be denied
      const denied = computeAuthorizationIntersection({
        actor: OPERATOR_ACTOR,
        grants: [parentGrant, childGrant],
        request: {
          tenantId: 'tenant_synth_001',
          projectId: 'proj_alpha',
          opportunityId: 'opp_alpha_001',
          requestedFields: ['requiredInputs'],
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
        },
        currentPolicyEpoch: 3,
        currentControlEpoch: 5,
        now: BASE_NOW,
      });
      expect(denied.allowed).toBe(false);
      if (!denied.allowed) {
        expect(denied.reasonCode).toBe('FIELD_NOT_AUTHORIZED');
      }
    });

    it('denies immediately when ANY dimension mismatches, is missing, revoked, or expired', () => {
      const cases: Array<{
        name: string;
        input: Parameters<typeof computeAuthorizationIntersection>[0];
        expectedCode: string;
      }> = [
        {
          name: 'tenant mismatch',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [makeGrant({ tenantId: 'tenant_other_002' })],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_alpha',
              opportunityId: 'opp_alpha_001',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
            },
            currentPolicyEpoch: 3,
            now: BASE_NOW,
          },
          expectedCode: 'TENANT_MISMATCH',
        },
        {
          name: 'project not authorized on actor',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [makeGrant({ projectId: 'proj_gamma' })],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_gamma',
              opportunityId: 'opp_alpha_001',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
            },
            currentPolicyEpoch: 3,
            now: BASE_NOW,
          },
          expectedCode: 'PROJECT_NOT_AUTHORIZED',
        },
        {
          name: 'opportunity mismatch (A vs B isolation)',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [makeGrant({ opportunityId: 'opp_alpha_001' })],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_alpha',
              opportunityId: 'opp_beta_002',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
            },
            currentPolicyEpoch: 3,
            now: BASE_NOW,
          },
          expectedCode: 'OPPORTUNITY_MISSING_OR_MISMATCH',
        },
        {
          name: 'purpose mismatch',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [makeGrant({ purpose: 'daily_check_readonly' })],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_alpha',
              opportunityId: 'opp_alpha_001',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
            },
            currentPolicyEpoch: 3,
            now: BASE_NOW,
          },
          expectedCode: 'PURPOSE_MISMATCH',
        },
        {
          name: 'destination mismatch',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [makeGrant({ destination: 'internal_workspace_only' })],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_alpha',
              opportunityId: 'opp_alpha_001',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'authorized_local_save',
            },
            currentPolicyEpoch: 3,
            now: BASE_NOW,
          },
          expectedCode: 'DESTINATION_MISMATCH',
        },
        {
          name: 'expired TTL',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [
              makeGrant({
                expiresAt: new Date(Date.parse(BASE_NOW) - 1000).toISOString(),
              }),
            ],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_alpha',
              opportunityId: 'opp_alpha_001',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
            },
            currentPolicyEpoch: 3,
            now: BASE_NOW,
          },
          expectedCode: 'GRANT_EXPIRED',
        },
        {
          name: 'revoked grant',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [makeGrant({ revokedAt: '2026-12-27T11:30:00.000Z' })],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_alpha',
              opportunityId: 'opp_alpha_001',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
            },
            currentPolicyEpoch: 3,
            now: BASE_NOW,
          },
          expectedCode: 'GRANT_REVOKED',
        },
        {
          name: 'stale policyEpoch',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [makeGrant({ policyEpoch: 2 })],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_alpha',
              opportunityId: 'opp_alpha_001',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
            },
            currentPolicyEpoch: 3,
            now: BASE_NOW,
          },
          expectedCode: 'POLICY_EPOCH_MISMATCH',
        },
        {
          name: 'stale controlEpoch',
          input: {
            actor: OPERATOR_ACTOR,
            grants: [makeGrant({ controlEpoch: 4 })],
            request: {
              tenantId: 'tenant_synth_001',
              projectId: 'proj_alpha',
              opportunityId: 'opp_alpha_001',
              requestedFields: ['serviceName'],
              purpose: 'opportunity_verify_03',
              destination: 'internal_workspace_only',
            },
            currentPolicyEpoch: 3,
            currentControlEpoch: 5,
            now: BASE_NOW,
          },
          expectedCode: 'CONTROL_EPOCH_STALE',
        },
      ];

      for (const tc of cases) {
        const res = computeAuthorizationIntersection(tc.input);
        expect(res.allowed, `Case "${tc.name}" should deny`).toBe(false);
        if (!res.allowed) {
          expect(res.reasonCode, `Case "${tc.name}" code`).toBe(
            tc.expectedCode,
          );
        }
      }
    });

    it('strictly forbids bots from inheriting creator privileges', () => {
      // 1. Tampered inheritsCreatorPrivileges=true rejected
      const tampered = {
        ...makeGrant({ botInstanceId: 'bot_01' }),
        inheritsCreatorPrivileges: true,
      } as unknown as AuthorizationGrant;

      const res1 = computeAuthorizationIntersection({
        actor: OPERATOR_ACTOR,
        grants: [tampered],
        request: {
          tenantId: 'tenant_synth_001',
          projectId: 'proj_alpha',
          opportunityId: 'opp_alpha_001',
          requestedFields: ['serviceName'],
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
          botInstanceId: 'bot_01',
        },
        currentPolicyEpoch: 3,
        now: BASE_NOW,
      });
      expect(res1.allowed).toBe(false);
      if (!res1.allowed) {
        expect(res1.reasonCode).toBe('BOT_CREATOR_INHERITANCE_FORBIDDEN');
      }

      // 2. Bot attempting to execute with creator's human grant (botInstanceId=null) rejected
      const res2 = computeAuthorizationIntersection({
        actor: OPERATOR_ACTOR,
        grants: [makeGrant({ botInstanceId: null })],
        request: {
          tenantId: 'tenant_synth_001',
          projectId: 'proj_alpha',
          opportunityId: 'opp_alpha_001',
          requestedFields: ['serviceName'],
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
          botInstanceId: 'bot_01',
        },
        currentPolicyEpoch: 3,
        now: BASE_NOW,
      });
      expect(res2.allowed).toBe(false);
      if (!res2.allowed) {
        expect(res2.reasonCode).toBe('BOT_CREATOR_INHERITANCE_FORBIDDEN');
      }

      // 3. Explicit bot-scoped grant with inheritsCreatorPrivileges=false succeeds
      const res3 = computeAuthorizationIntersection({
        actor: OPERATOR_ACTOR,
        grants: [
          makeGrant({
            botInstanceId: 'bot_01',
            allowedFields: ['serviceName'],
          }),
        ],
        request: {
          tenantId: 'tenant_synth_001',
          projectId: 'proj_alpha',
          opportunityId: 'opp_alpha_001',
          requestedFields: ['serviceName'],
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
          botInstanceId: 'bot_01',
        },
        currentPolicyEpoch: 3,
        now: BASE_NOW,
      });
      expect(res3.allowed).toBe(true);
    });
  });

  describe('Per-run scoped delegation tokens & G05 uniform 404', () => {
    it('mints and verifies minimal scoped delegation token and rejects widening or tampering', () => {
      const intersection = computeAuthorizationIntersection({
        actor: OPERATOR_ACTOR,
        grants: [makeGrant()],
        request: {
          tenantId: 'tenant_synth_001',
          projectId: 'proj_alpha',
          opportunityId: 'opp_alpha_001',
          requestedFields: ['serviceName', 'requiredInputs'],
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
        },
        currentPolicyEpoch: 3,
        currentControlEpoch: 5,
        now: BASE_NOW,
      });
      expect(intersection.allowed).toBe(true);
      if (!intersection.allowed) return;

      // Narrowing rejects extending expiresAt or widening fields
      const widened = narrowEffectiveScope(
        intersection.effectiveScope,
        {
          allowedFields: ['serviceName', 'deliverableScope'],
          expiresAt: EARLIER_EXPIRES_AT,
        },
        BASE_NOW,
      );
      expect(widened.allowed).toBe(false);

      const minted = mintDelegationToken({
        effectiveScope: intersection.effectiveScope,
        runId: 'run_w1s2_0001',
        granterActorId: 'approver_a',
        allowedTools: ['opportunity.read_evidence', 'opportunity.check_sql'],
        allowedFields: ['serviceName'],
        expiresAt: EARLIER_EXPIRES_AT,
        signingSecret: SIGNING_SECRET,
        now: BASE_NOW,
      });

      const ok = verifyDelegationToken(minted.token, {
        signingSecret: SIGNING_SECRET,
        tenantId: 'tenant_synth_001',
        projectId: 'proj_alpha',
        opportunityId: 'opp_alpha_001',
        runId: 'run_w1s2_0001',
        requiredTool: 'opportunity.read_evidence',
        requiredFields: ['serviceName'],
        currentPolicyEpoch: 3,
        currentControlEpoch: 5,
        now: BASE_NOW,
      });
      expect(ok.valid).toBe(true);

      // Disallowed tool rejected
      const badTool = verifyDelegationToken(minted.token, {
        signingSecret: SIGNING_SECRET,
        tenantId: 'tenant_synth_001',
        projectId: 'proj_alpha',
        opportunityId: 'opp_alpha_001',
        requiredTool: 'release.issue_04',
        currentPolicyEpoch: 3,
        currentControlEpoch: 5,
        now: BASE_NOW,
      });
      expect(badTool.valid).toBe(false);
      if (!badTool.valid) {
        expect(badTool.code).toBe('TOOL_NOT_ALLOWED');
      }

      // Tampered token rejected
      const tamperedToken = `${minted.token.slice(0, -4)}xxxx`;
      const badSig = verifyDelegationToken(tamperedToken, {
        signingSecret: SIGNING_SECRET,
        tenantId: 'tenant_synth_001',
        projectId: 'proj_alpha',
        opportunityId: 'opp_alpha_001',
        currentPolicyEpoch: 3,
        currentControlEpoch: 5,
        now: BASE_NOW,
      });
      expect(badSig.valid).toBe(false);
      if (!badSig.valid) {
        expect(badSig.code).toBe('INVALID_SIGNATURE');
      }

      // Control-plane revocation hook fails closed immediately
      const revoked = verifyDelegationToken(minted.token, {
        signingSecret: SIGNING_SECRET,
        tenantId: 'tenant_synth_001',
        projectId: 'proj_alpha',
        opportunityId: 'opp_alpha_001',
        currentPolicyEpoch: 3,
        currentControlEpoch: 5,
        now: BASE_NOW,
        assertNotRevokedSync: () => {
          throw new Error('REVOKED');
        },
      });
      expect(revoked.valid).toBe(false);
      if (!revoked.valid) {
        expect(revoked.code).toBe('REVOKED_BY_CONTROL_PLANE');
      }
    });

    it('returns byte-identical G05 uniform 404 envelopes with constant-work normalization', async () => {
      const reqId = 'req_g05_0001';
      const direct = toUniformNotFound(reqId);
      expect(UniformNotFoundErrorSchema.parse(direct)).toEqual({
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
        requestId: reqId,
      });

      const t0 = performance.now();
      const nonexistent = await resolveAuthorizedOrUniformNotFound(
        reqId,
        'opp_does_not_exist',
        async () => ({ exists: false, authorized: false }),
        { minDurationMs: 6, dummyHashRounds: 32 },
      );
      const nonexistentMs = performance.now() - t0;

      const t1 = performance.now();
      const unauthorized = await resolveAuthorizedOrUniformNotFound(
        reqId,
        'opp_secret_beta',
        async () => ({
          exists: true,
          authorized: false,
          resource: { secret: 'hidden' },
        }),
        { minDurationMs: 6, dummyHashRounds: 32 },
      );
      const unauthorizedMs = performance.now() - t1;

      expect(nonexistent.found).toBe(false);
      expect(unauthorized.found).toBe(false);
      if (!nonexistent.found && !unauthorized.found) {
        expect(JSON.stringify(nonexistent.error)).toBe(
          JSON.stringify(unauthorized.error),
        );
      }
      expect(nonexistentMs).toBeGreaterThanOrEqual(5.5);
      expect(unauthorizedMs).toBeGreaterThanOrEqual(5.5);
    });
  });

  describe('G06 SME Separation of Duties', () => {
    it('allows distinct two-person approval/review and rejects same-person without opt-in', () => {
      const twoPerson = evaluateSmeSeparationOfDuties({
        approverActorId: 'approver_a',
        reviewerActorId: 'reviewer_b',
        smeSinglePersonModeEnabled: false,
        singlePersonModeOptInAt: null,
        stage1Confirmation: {
          confirmationId: 'conf_01',
          actorId: 'approver_a',
          stage: 1,
          actionSummary: 'Approve sanitized 3 fields',
          confirmedAt: '2026-12-27T12:00:00.000Z',
        },
        stage2Confirmation: {
          confirmationId: 'conf_02',
          actorId: 'reviewer_b',
          stage: 2,
          actionSummary: 'Independent deliverable review',
          confirmedAt: '2026-12-27T12:01:00.000Z',
        },
      });
      expect(twoPerson.allowed).toBe(true);
      if (twoPerson.allowed) {
        expect(twoPerson.mode).toBe('two_person');
        expect(twoPerson.record.selfReviewMarker).toBe(false);
      }

      const samePersonBlocked = evaluateSmeSeparationOfDuties({
        approverActorId: 'owner_a',
        reviewerActorId: 'owner_a',
        smeSinglePersonModeEnabled: false,
        singlePersonModeOptInAt: null,
        stage1Confirmation: {
          confirmationId: 'conf_01',
          actorId: 'owner_a',
          stage: 1,
          actionSummary: 'Stage 1',
          confirmedAt: '2026-12-27T12:00:00.000Z',
        },
        stage2Confirmation: {
          confirmationId: 'conf_02',
          actorId: 'owner_a',
          stage: 2,
          actionSummary: 'Stage 2',
          confirmedAt: '2026-12-27T12:01:00.000Z',
        },
      });
      expect(samePersonBlocked.allowed).toBe(false);
      if (!samePersonBlocked.allowed) {
        expect(samePersonBlocked.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }
    });

    it('enforces explicit opt-in, selfReviewMarker=true, and two sequential independent confirmations in single_person_self_review mode', () => {
      const validSingle = evaluateSmeSeparationOfDuties({
        approverActorId: 'owner_a',
        reviewerActorId: 'owner_a',
        smeSinglePersonModeEnabled: true,
        requestSinglePersonSelfReview: true,
        singlePersonModeOptInAt: '2026-12-27T11:55:00.000Z',
        stage1Confirmation: {
          confirmationId: 'conf_single_01',
          actorId: 'owner_a',
          stage: 1,
          actionSummary: 'First confirmation: verify 3-field digest',
          confirmedAt: '2026-12-27T12:00:00.000Z',
        },
        stage2Confirmation: {
          confirmationId: 'conf_single_02',
          actorId: 'owner_a',
          stage: 2,
          actionSummary: 'Second confirmation: self-review release sign-off',
          confirmedAt: '2026-12-27T12:00:15.000Z',
        },
      });
      expect(validSingle.allowed).toBe(true);
      if (validSingle.allowed) {
        expect(validSingle.mode).toBe('single_person_self_review');
        expect(validSingle.record.selfReviewMarker).toBe(true);
        expect(validSingle.auditTrail.selfReviewMarker).toBe(true);
        expect(validSingle.auditTrail.confirmationSeparationMs).toBe(15_000);
      }

      // Reusing same confirmationId must be rejected
      const nonIndependent = evaluateSmeSeparationOfDuties({
        approverActorId: 'owner_a',
        reviewerActorId: 'owner_a',
        smeSinglePersonModeEnabled: true,
        requestSinglePersonSelfReview: true,
        singlePersonModeOptInAt: '2026-12-27T11:55:00.000Z',
        stage1Confirmation: {
          confirmationId: 'conf_dup',
          actorId: 'owner_a',
          stage: 1,
          actionSummary: 'Stage 1',
          confirmedAt: '2026-12-27T12:00:00.000Z',
        },
        stage2Confirmation: {
          confirmationId: 'conf_dup',
          actorId: 'owner_a',
          stage: 2,
          actionSummary: 'Stage 2',
          confirmedAt: '2026-12-27T12:00:15.000Z',
        },
      });
      expect(nonIndependent.allowed).toBe(false);
      if (!nonIndependent.allowed) {
        expect(nonIndependent.code).toBe('CONFIRMATIONS_NOT_INDEPENDENT');
      }

      // Non-sequential timestamps rejected
      const nonSequential = evaluateSmeSeparationOfDuties({
        approverActorId: 'owner_a',
        reviewerActorId: 'owner_a',
        smeSinglePersonModeEnabled: true,
        requestSinglePersonSelfReview: true,
        singlePersonModeOptInAt: '2026-12-27T11:55:00.000Z',
        stage1Confirmation: {
          confirmationId: 'conf_s1',
          actorId: 'owner_a',
          stage: 1,
          actionSummary: 'Stage 1',
          confirmedAt: '2026-12-27T12:00:15.000Z',
        },
        stage2Confirmation: {
          confirmationId: 'conf_s2',
          actorId: 'owner_a',
          stage: 2,
          actionSummary: 'Stage 2',
          confirmedAt: '2026-12-27T12:00:15.000Z',
        },
      });
      expect(nonSequential.allowed).toBe(false);
      if (!nonSequential.allowed) {
        expect(nonSequential.code).toBe('CONFIRMATIONS_NOT_SEQUENTIAL');
      }
    });
  });
});
