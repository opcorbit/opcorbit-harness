import {
  ActorSchema,
  TenantSchema,
  type Actor,
  type Tenant,
} from '@contracts/identity';
import rawFixtures from './opportunities.json';

export interface FixtureEvidenceItem {
  evidenceId: string;
  sourceTitle: string;
  evidenceVersion: number;
  excerpt: string;
  digest: string;
  observedDate: string;
  expired: boolean;
  isHiddenDependent: boolean;
}

export interface FixtureReleaseItem {
  releaseId: string;
  visibleToOperator: boolean;
  serviceName: string;
  requiredInputs: string[];
  deliverableScope: string;
  threeFieldValueDigest: string;
  approverId: string;
  purpose: string;
  evidenceVersion: number;
  policyEpoch: number;
  status: 'active' | 'invalidated' | 'expired' | 'revoked';
  issuedAt: string;
  expiresAt: string;
}

export interface FixtureArtifactItem {
  artifactId: string;
  releaseId: string;
  visibleToOperator: boolean;
  artifactKind: 'brand_onepager_04' | 'evidence_export' | 'audit_pack';
  version: number;
  sha256Digest: string;
  byteLength: number;
  evidenceVersion: number;
  policyEpoch: number;
  approvalStatus:
    | 'draft_pending_review'
    | 'approved_internal_only'
    | 'returned_for_revision'
    | 'invalidated';
}

export interface SyntheticOpportunityFixture {
  opportunityId: 'opp_alpha_001' | 'opp_beta_002';
  tenantId: string;
  projectId: string;
  codeName: string;
  title: string;
  canaryMarker: string;
  evidenceVersion: number;
  policyEpoch: number;
  buyerVerified: boolean;
  sourceReadOnly: true;
  evidence: FixtureEvidenceItem[];
  conflicts: Array<{
    conflictId: string;
    topic: string;
    claimA: string;
    claimB: string;
    evidenceIds: string[];
  }>;
  missingEvidence: Array<{
    itemKey: string;
    description: string;
    blocksStage04Release: boolean;
  }>;
  releases: FixtureReleaseItem[];
  artifacts: FixtureArtifactItem[];
}

export interface SyntheticFixtureBundle {
  fixtureVersion: string;
  syntheticOnly: true;
  containsRealPii: false;
  tenant: Tenant;
  actors: Actor[];
  opportunities: {
    opp_alpha_001: SyntheticOpportunityFixture;
    opp_beta_002: SyntheticOpportunityFixture;
  };
}

export function loadSyntheticFixtures(): SyntheticFixtureBundle {
  const tenant = TenantSchema.parse(rawFixtures.tenant);
  const actors = rawFixtures.actors.map((actor) => ActorSchema.parse(actor));

  return {
    fixtureVersion: rawFixtures.fixtureVersion,
    syntheticOnly: true,
    containsRealPii: false,
    tenant,
    actors,
    opportunities:
      rawFixtures.opportunities as SyntheticFixtureBundle['opportunities'],
  };
}

export const SYNTHETIC_OPPORTUNITY_IDS = {
  ALPHA: 'opp_alpha_001',
  BETA: 'opp_beta_002',
} as const;

export const SYNTHETIC_ACTOR_IDS = {
  APPROVER_A: 'approver_a',
  REVIEWER_B: 'reviewer_b',
  UNAUTHORIZED_C: 'unauthorized_c',
  SINGLE_SME_OWNER: 'single_sme_owner',
} as const;
