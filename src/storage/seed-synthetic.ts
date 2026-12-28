import {
  SYNTHETIC_ACTOR_IDS,
  SYNTHETIC_OPPORTUNITY_IDS,
  loadSyntheticFixtures,
  type FixtureEvidenceItem,
  type SyntheticFixtureBundle,
} from '@fixtures/v1/opportunities';
import {
  artifacts,
  authorizationGrants,
  meteringAccounts,
  opportunities,
  opportunityEvidence,
  releases,
  tenants,
  users,
  workGraphs,
  workNodes,
} from '@db/schema/index';
import { withAppTransaction, type AppDatabase } from './db';

export const SYNTHETIC_SEED_IDS = {
  TENANT_PRIMARY: 'tenant_synth_001',
  TENANT_ISOLATED: 'tenant_synth_iso_002',
  ACTOR_ISOLATED: 'iso_actor_001',
  OPPORTUNITY_ISOLATED: 'opp_iso_999',
  WORK_GRAPH_ALPHA: 'wg_synth_alpha_001',
  WORK_NODE_ALPHA_1: 'wn_synth_alpha_001',
  WORK_NODE_ALPHA_2: 'wn_synth_alpha_002',
  METERING_ACCOUNT_PRIMARY: 'acct_synth_byos_001',
  GRANT_ALPHA_APPROVER: 'grant_alpha_approver_001',
  GRANT_ALPHA_PENDING_DELEGATION_VISIBLE: 'grant_alpha_deleg_vis_001',
  GRANT_ALPHA_PENDING_DELEGATION_HIDDEN: 'grant_alpha_deleg_hid_002',
  GRANT_BETA_OPERATOR: 'grant_beta_operator_001',
  GRANT_BETA_OWNER: 'grant_beta_owner_001',
} as const;

export interface SeedSyntheticOptions {
  /** Also seed a second isolated tenant (`tenant_synth_iso_002`) for cross-tenant isolation tests. */
  includeIsolatedTenant?: boolean;
  /** Reset mutable statuses (evidenceVersion, policyEpoch, release/artifact/grant states) to fixture defaults. */
  resetMutableState?: boolean;
}

export interface SeedSyntheticSummary {
  fixtureVersion: string;
  tenantIds: string[];
  actorIds: string[];
  opportunityIds: string[];
  evidenceIds: string[];
  releaseIds: string[];
  artifactIds: string[];
  grantIds: string[];
}

function inferEvidenceKind(item: FixtureEvidenceItem): string {
  if (item.evidenceId.includes('device')) return 'internal_test_device_log';
  if (item.evidenceId.includes('quote')) return 'quote_draft';
  if (item.evidenceId.includes('schedule') || item.expired) {
    return 'meeting_note';
  }
  return 'source_excerpt';
}

/**
 * Idempotently seeds synthetic fixtures from `@fixtures/v1/opportunities` into
 * PostgreSQL 18 (`opcorbit_harness` / `opcorbit_harness_test`).
 *
 * Safe to invoke repeatedly in integration test setup. When `resetMutableState`
 * is true (default), resets opportunity versions, release/artifact invalidation
 * flags, and authorization grant revocations back to baseline fixture state.
 */
export async function seedSyntheticFixtures(
  db: AppDatabase,
  options: SeedSyntheticOptions = {},
): Promise<SeedSyntheticSummary> {
  const includeIsolatedTenant = options.includeIsolatedTenant ?? true;
  const resetMutableState = options.resetMutableState ?? true;
  const bundle: SyntheticFixtureBundle = loadSyntheticFixtures();

  const seededTenantIds: string[] = [];
  const seededActorIds: string[] = [];
  const seededOpportunityIds: string[] = [];
  const seededEvidenceIds: string[] = [];
  const seededReleaseIds: string[] = [];
  const seededArtifactIds: string[] = [];
  const seededGrantIds: string[] = [];

  await withAppTransaction(db, async (tx) => {
    // 1. Primary synthetic tenant
    await tx
      .insert(tenants)
      .values({
        id: bundle.tenant.tenantId,
        displayName: bundle.tenant.displayName,
        smeSinglePersonModeEnabled: bundle.tenant.smeSinglePersonModeEnabled,
        defaultExecutionMode: bundle.tenant.defaultExecutionMode,
        createdAt: new Date(bundle.tenant.createdAt),
      })
      .onConflictDoUpdate({
        target: tenants.id,
        set: {
          displayName: bundle.tenant.displayName,
          smeSinglePersonModeEnabled: bundle.tenant.smeSinglePersonModeEnabled,
          defaultExecutionMode: bundle.tenant.defaultExecutionMode,
        },
      });
    seededTenantIds.push(bundle.tenant.tenantId);

    // 2. Primary synthetic actors
    for (const actor of bundle.actors) {
      await tx
        .insert(users)
        .values({
          id: actor.actorId,
          tenantId: actor.tenantId,
          displayName: actor.displayName,
          role: actor.role,
          allowedProjectIds: actor.allowedProjectIds,
          active: actor.active,
        })
        .onConflictDoUpdate({
          target: users.id,
          set: {
            displayName: actor.displayName,
            role: actor.role,
            allowedProjectIds: actor.allowedProjectIds,
            active: actor.active,
          },
        });
      seededActorIds.push(actor.actorId);
    }

    // 3. Opportunities (opp_alpha_001 & opp_beta_002) + evidence + releases + artifacts
    const opportunityList = [
      bundle.opportunities[SYNTHETIC_OPPORTUNITY_IDS.ALPHA],
      bundle.opportunities[SYNTHETIC_OPPORTUNITY_IDS.BETA],
    ];

    for (const opp of opportunityList) {
      const metadataPayload = {
        canaryMarker: opp.canaryMarker,
        fixtureConflicts: opp.conflicts,
        fixtureMissingEvidence: opp.missingEvidence,
        hiddenReleaseIds: opp.releases
          .filter((r) => !r.visibleToOperator)
          .map((r) => r.releaseId),
      };

      if (resetMutableState) {
        await tx
          .insert(opportunities)
          .values({
            id: opp.opportunityId,
            tenantId: opp.tenantId,
            projectId: opp.projectId,
            codeName: opp.codeName,
            title: opp.title,
            evidenceVersion: opp.evidenceVersion,
            policyEpoch: opp.policyEpoch,
            buyerVerified: opp.buyerVerified,
            sourceReadOnly: true,
            status: 'needs_verification',
            metadata: metadataPayload,
          })
          .onConflictDoUpdate({
            target: opportunities.id,
            set: {
              projectId: opp.projectId,
              codeName: opp.codeName,
              title: opp.title,
              evidenceVersion: opp.evidenceVersion,
              policyEpoch: opp.policyEpoch,
              buyerVerified: opp.buyerVerified,
              sourceReadOnly: true,
              status: 'needs_verification',
              metadata: metadataPayload,
              updatedAt: new Date(),
            },
          });
      } else {
        await tx
          .insert(opportunities)
          .values({
            id: opp.opportunityId,
            tenantId: opp.tenantId,
            projectId: opp.projectId,
            codeName: opp.codeName,
            title: opp.title,
            evidenceVersion: opp.evidenceVersion,
            policyEpoch: opp.policyEpoch,
            buyerVerified: opp.buyerVerified,
            sourceReadOnly: true,
            status: 'needs_verification',
            metadata: metadataPayload,
          })
          .onConflictDoNothing({ target: opportunities.id });
      }
      seededOpportunityIds.push(opp.opportunityId);

      // Evidence items (immutable source ledger rows)
      for (const ev of opp.evidence) {
        await tx
          .insert(opportunityEvidence)
          .values({
            id: ev.evidenceId,
            tenantId: opp.tenantId,
            opportunityId: opp.opportunityId,
            evidenceVersion: ev.evidenceVersion,
            sourceTitle: ev.sourceTitle,
            evidenceKind: inferEvidenceKind(ev),
            excerpt: ev.excerpt,
            sha256Digest: ev.digest,
            observedDate: ev.observedDate,
            isExpired: ev.expired,
            isHiddenDependent: ev.isHiddenDependent,
          })
          .onConflictDoNothing({ target: opportunityEvidence.id });
        seededEvidenceIds.push(ev.evidenceId);
      }

      // Releases (honoring releases_sod_self_review_chk constraint!)
      for (const rel of opp.releases) {
        const isSinglePerson =
          rel.approverId === SYNTHETIC_ACTOR_IDS.SINGLE_SME_OWNER;
        const issuedAt = new Date(rel.issuedAt);
        const stage1At = new Date(issuedAt.getTime() - 10 * 60_000);
        const stage2At = new Date(issuedAt.getTime() - 5 * 60_000);
        const optInAt = isSinglePerson
          ? new Date(issuedAt.getTime() - 60 * 60_000)
          : null;
        const reviewerUserId = isSinglePerson
          ? SYNTHETIC_ACTOR_IDS.SINGLE_SME_OWNER
          : SYNTHETIC_ACTOR_IDS.REVIEWER_B;

        const baseReleaseValues = {
          id: rel.releaseId,
          tenantId: opp.tenantId,
          projectId: opp.projectId,
          opportunityId: opp.opportunityId,
          issuer: 'main_ts_control_plane',
          serviceName: rel.serviceName,
          requiredInputs: rel.requiredInputs,
          deliverableScope: rel.deliverableScope,
          threeFieldValueDigest: rel.threeFieldValueDigest,
          approverUserId: rel.approverId,
          reviewerUserId,
          smeSinglePersonMode: isSinglePerson,
          selfReviewMarker: isSinglePerson,
          singlePersonModeOptInAt: optInAt,
          confirmationStage1At: stage1At,
          confirmationStage2At: stage2At,
          purpose: rel.purpose,
          evidenceVersion: rel.evidenceVersion,
          policyEpoch: rel.policyEpoch,
          status: rel.status,
          issuedAt,
          expiresAt: new Date(rel.expiresAt),
          invalidatedAt: null,
        };

        if (resetMutableState) {
          await tx
            .insert(releases)
            .values(baseReleaseValues)
            .onConflictDoUpdate({
              target: releases.id,
              set: {
                serviceName: rel.serviceName,
                requiredInputs: rel.requiredInputs,
                deliverableScope: rel.deliverableScope,
                threeFieldValueDigest: rel.threeFieldValueDigest,
                evidenceVersion: rel.evidenceVersion,
                policyEpoch: rel.policyEpoch,
                status: rel.status,
                expiresAt: new Date(rel.expiresAt),
                invalidatedAt: null,
              },
            });
        } else {
          await tx
            .insert(releases)
            .values(baseReleaseValues)
            .onConflictDoNothing({ target: releases.id });
        }
        seededReleaseIds.push(rel.releaseId);
      }

      // Artifacts (honoring artifacts_storage_zone_chk + isHiddenFromOperator)
      for (const art of opp.artifacts) {
        const baseArtifactValues = {
          id: art.artifactId,
          tenantId: opp.tenantId,
          projectId: opp.projectId,
          opportunityId: opp.opportunityId,
          releaseId: art.releaseId,
          artifactKind: art.artifactKind,
          version: art.version,
          sha256Digest: art.sha256Digest,
          byteLength: art.byteLength,
          storageZone: 'isolated_immutable_vault',
          evidenceVersion: art.evidenceVersion,
          policyEpoch: art.policyEpoch,
          approvalStatus: art.approvalStatus,
          isHiddenFromOperator: !art.visibleToOperator,
        };

        if (resetMutableState) {
          await tx
            .insert(artifacts)
            .values(baseArtifactValues)
            .onConflictDoUpdate({
              target: artifacts.id,
              set: {
                evidenceVersion: art.evidenceVersion,
                policyEpoch: art.policyEpoch,
                approvalStatus: art.approvalStatus,
                isHiddenFromOperator: !art.visibleToOperator,
              },
            });
        } else {
          await tx
            .insert(artifacts)
            .values(baseArtifactValues)
            .onConflictDoNothing({ target: artifacts.id });
        }
        seededArtifactIds.push(art.artifactId);
      }
    }

    // 4. Synthetic Authorization Grants & Pending Delegations (for G05 & L0 SQL)
    const expiresAt = new Date('2027-01-31T00:00:00.000Z');
    const grantsToSeed = [
      {
        id: SYNTHETIC_SEED_IDS.GRANT_ALPHA_APPROVER,
        tenantId: bundle.tenant.tenantId,
        projectId: 'proj_synth_pilot_a',
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        granteeUserId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        granterUserId: SYNTHETIC_ACTOR_IDS.SINGLE_SME_OWNER,
        botInstanceId: null,
        allowedFields: ['serviceName', 'requiredInputs', 'deliverableScope'],
        purpose: 'opportunity_verify_03',
        destination: 'internal_workspace_only',
        policyEpoch: 1,
        controlEpoch: 1,
        inheritsCreatorPrivileges: false,
        expiresAt,
        revokedAt: null,
      },
      {
        id: SYNTHETIC_SEED_IDS.GRANT_ALPHA_PENDING_DELEGATION_VISIBLE,
        tenantId: bundle.tenant.tenantId,
        projectId: 'proj_synth_pilot_a',
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        granteeUserId: SYNTHETIC_ACTOR_IDS.REVIEWER_B,
        granterUserId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        botInstanceId: 'bot_alpha_visible_draft_01',
        allowedFields: ['serviceName', 'requiredInputs', 'deliverableScope'],
        purpose: 'brand_onepager_04',
        destination: 'stage_04_readonly_release',
        policyEpoch: 1,
        controlEpoch: 1,
        inheritsCreatorPrivileges: false,
        expiresAt,
        revokedAt: null,
      },
      {
        id: SYNTHETIC_SEED_IDS.GRANT_ALPHA_PENDING_DELEGATION_HIDDEN,
        tenantId: bundle.tenant.tenantId,
        projectId: 'proj_synth_pilot_a',
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.ALPHA,
        granteeUserId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
        granterUserId: SYNTHETIC_ACTOR_IDS.SINGLE_SME_OWNER,
        botInstanceId: 'bot_alpha_hidden_exec_02',
        allowedFields: ['deliverableScope'],
        purpose: 'deliverable_review',
        destination: 'stage_04_readonly_release',
        policyEpoch: 1,
        controlEpoch: 1,
        inheritsCreatorPrivileges: false,
        expiresAt,
        revokedAt: null,
      },
      {
        id: SYNTHETIC_SEED_IDS.GRANT_BETA_OPERATOR,
        tenantId: bundle.tenant.tenantId,
        projectId: 'proj_synth_pilot_b',
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.BETA,
        granteeUserId: SYNTHETIC_ACTOR_IDS.UNAUTHORIZED_C,
        granterUserId: SYNTHETIC_ACTOR_IDS.SINGLE_SME_OWNER,
        botInstanceId: 'bot_beta_operator_01',
        allowedFields: ['serviceName', 'requiredInputs', 'deliverableScope'],
        purpose: 'opportunity_verify_03',
        destination: 'internal_workspace_only',
        policyEpoch: 1,
        controlEpoch: 1,
        inheritsCreatorPrivileges: false,
        expiresAt,
        revokedAt: null,
      },
      {
        id: SYNTHETIC_SEED_IDS.GRANT_BETA_OWNER,
        tenantId: bundle.tenant.tenantId,
        projectId: 'proj_synth_pilot_b',
        opportunityId: SYNTHETIC_OPPORTUNITY_IDS.BETA,
        granteeUserId: SYNTHETIC_ACTOR_IDS.SINGLE_SME_OWNER,
        granterUserId: SYNTHETIC_ACTOR_IDS.SINGLE_SME_OWNER,
        botInstanceId: null,
        allowedFields: ['serviceName', 'requiredInputs', 'deliverableScope'],
        purpose: 'release_issue_03_to_04',
        destination: 'stage_04_readonly_release',
        policyEpoch: 1,
        controlEpoch: 1,
        inheritsCreatorPrivileges: false,
        expiresAt,
        revokedAt: null,
      },
    ];

    for (const grant of grantsToSeed) {
      if (resetMutableState) {
        await tx
          .insert(authorizationGrants)
          .values(grant)
          .onConflictDoUpdate({
            target: authorizationGrants.id,
            set: {
              policyEpoch: grant.policyEpoch,
              controlEpoch: grant.controlEpoch,
              expiresAt: grant.expiresAt,
              revokedAt: null,
            },
          });
      } else {
        await tx
          .insert(authorizationGrants)
          .values(grant)
          .onConflictDoNothing({ target: authorizationGrants.id });
      }
      seededGrantIds.push(grant.id);
    }

    // 5. Synthetic Work Graph, Work Nodes & Metering Account (supports lock-order & version-conflict live tests)
    await tx
      .insert(workGraphs)
      .values({
        id: SYNTHETIC_SEED_IDS.WORK_GRAPH_ALPHA,
        tenantId: bundle.tenant.tenantId,
        projectId: 'proj_synth_pilot_a',
        workRev: 1,
        planRev: 1,
        graphRev: 1,
        maxActiveSlots: 1,
        allowRecursion: false,
        totalBudgetCapCents: 10_000,
        status: 'planning',
      })
      .onConflictDoUpdate({
        target: workGraphs.id,
        set: resetMutableState
          ? { workRev: 1, planRev: 1, graphRev: 1, status: 'planning', updatedAt: new Date() }
          : { updatedAt: new Date() },
      });

    await tx
      .insert(workNodes)
      .values([
        {
          id: SYNTHETIC_SEED_IDS.WORK_NODE_ALPHA_1,
          workGraphId: SYNTHETIC_SEED_IDS.WORK_GRAPH_ALPHA,
          tenantId: bundle.tenant.tenantId,
          nodeKey: 'node_verify_03',
          kind: 'plan_split',
          title: '合成商机 03 核对节点',
          dependsOnNodeKeys: [],
          requiredForClosure: true,
          budgetCapCents: 2_000,
          status: 'not_dispatched',
          nodeRev: 1,
        },
        {
          id: SYNTHETIC_SEED_IDS.WORK_NODE_ALPHA_2,
          workGraphId: SYNTHETIC_SEED_IDS.WORK_GRAPH_ALPHA,
          tenantId: bundle.tenant.tenantId,
          nodeKey: 'node_onepager_04',
          kind: 'branch_execution',
          title: '合成品牌单页 04 节点',
          dependsOnNodeKeys: ['node_verify_03'],
          requiredForClosure: true,
          budgetCapCents: 3_000,
          status: 'waiting_dependency',
          nodeRev: 1,
        },
      ])
      .onConflictDoNothing({ target: workNodes.id });

    await tx
      .insert(meteringAccounts)
      .values({
        id: SYNTHETIC_SEED_IDS.METERING_ACCOUNT_PRIMARY,
        tenantId: bundle.tenant.tenantId,
        accountKind: 'byos_internal_self_use',
        currency: 'CNY',
        balanceCents: 100_000,
        reservedCents: 0,
      })
      .onConflictDoNothing({ target: meteringAccounts.id });

    // 6. Optional second isolated synthetic tenant for strict cross-tenant isolation proofs
    if (includeIsolatedTenant) {
      await tx
        .insert(tenants)
        .values({
          id: SYNTHETIC_SEED_IDS.TENANT_ISOLATED,
          displayName: '合成隔离对照企业有限公司',
          smeSinglePersonModeEnabled: false,
          defaultExecutionMode: 'byok',
        })
        .onConflictDoNothing({ target: tenants.id });
      seededTenantIds.push(SYNTHETIC_SEED_IDS.TENANT_ISOLATED);

      await tx
        .insert(users)
        .values({
          id: SYNTHETIC_SEED_IDS.ACTOR_ISOLATED,
          tenantId: SYNTHETIC_SEED_IDS.TENANT_ISOLATED,
          displayName: '隔离租户成员',
          role: 'sme_owner',
          allowedProjectIds: ['proj_iso_999'],
          active: true,
        })
        .onConflictDoNothing({ target: users.id });
      seededActorIds.push(SYNTHETIC_SEED_IDS.ACTOR_ISOLATED);

      await tx
        .insert(opportunities)
        .values({
          id: SYNTHETIC_SEED_IDS.OPPORTUNITY_ISOLATED,
          tenantId: SYNTHETIC_SEED_IDS.TENANT_ISOLATED,
          projectId: 'proj_iso_999',
          codeName: 'SYNTH-ISO',
          title: '隔离租户商机（严禁跨租户访问）',
          evidenceVersion: 1,
          policyEpoch: 1,
          buyerVerified: true,
          sourceReadOnly: true,
          status: 'needs_verification',
          metadata: { canaryMarker: 'SYNTH_ISO_CANARY_999Z' },
        })
        .onConflictDoNothing({ target: opportunities.id });
      seededOpportunityIds.push(SYNTHETIC_SEED_IDS.OPPORTUNITY_ISOLATED);
    }
  });

  return {
    fixtureVersion: bundle.fixtureVersion,
    tenantIds: seededTenantIds,
    actorIds: seededActorIds,
    opportunityIds: seededOpportunityIds,
    evidenceIds: seededEvidenceIds,
    releaseIds: seededReleaseIds,
    artifactIds: seededArtifactIds,
    grantIds: seededGrantIds,
  };
}
