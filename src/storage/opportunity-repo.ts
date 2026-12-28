import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  ExecutionAuditMetadataSchema,
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
} from '@contracts/identity';
import {
  artifacts,
  auditEvents,
  opportunities,
  opportunityEvidence,
  releases,
  workGraphs,
} from '@db/schema/index';
import {
  DuplicateSubmissionError,
  ResourceNotFoundError,
  SourceLedgerReadOnlyError,
  VersionConflictError,
  assertOpportunityScope,
  assertTenantScope,
  assertValidTenantScope,
  isPgErrorCode,
  type AppDbOrTx,
  type TenantScope,
} from './db';

export type OpportunityRow = typeof opportunities.$inferSelect;
export type OpportunityEvidenceRow = typeof opportunityEvidence.$inferSelect;
export type ReleaseRow = typeof releases.$inferSelect;
export type ArtifactRow = typeof artifacts.$inferSelect;
export type WorkGraphRow = typeof workGraphs.$inferSelect;
export type AuditEventRow = typeof auditEvents.$inferSelect;

export interface OpportunityWithEvidenceSnapshot {
  opportunity: OpportunityRow;
  evidence: OpportunityEvidenceRow[];
}

export interface ListEvidenceOptions {
  evidenceVersion?: number;
  includeHiddenDependents?: boolean;
}

export interface AdvanceOpportunityVersionInput {
  opportunityId: string;
  ifMatchEvidenceVersion: number;
  nextPolicyEpoch?: number;
  status?: string;
}

export interface AppendEvidenceInput {
  id: string;
  tenantId: string;
  opportunityId: string;
  evidenceVersion: number;
  sourceTitle: string;
  evidenceKind: string;
  excerpt: string;
  sha256Digest: string;
  observedDate: string;
  isExpired?: boolean;
  isHiddenDependent?: boolean;
}

export interface CreateReleaseInput {
  id: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  serviceName: string;
  requiredInputs: string[];
  deliverableScope: string;
  threeFieldValueDigest: string;
  approverUserId: string;
  reviewerUserId: string | null;
  smeSinglePersonMode: boolean;
  selfReviewMarker: boolean;
  singlePersonModeOptInAt: Date | null;
  confirmationStage1At: Date;
  confirmationStage2At: Date;
  purpose: string;
  evidenceVersion: number;
  policyEpoch: number;
  status?: 'active' | 'invalidated' | 'expired' | 'revoked';
  issuedAt?: Date;
  expiresAt: Date;
}

export interface CreateArtifactInput {
  id: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  releaseId: string;
  artifactKind: 'brand_onepager_04' | 'evidence_export' | 'audit_pack';
  version: number;
  sha256Digest: string;
  byteLength: number;
  evidenceVersion: number;
  policyEpoch: number;
  approvalStatus?:
    | 'draft_pending_review'
    | 'approved_internal_only'
    | 'returned_for_revision'
    | 'invalidated';
  isHiddenFromOperator?: boolean;
}

export interface UpdateWorkGraphRevisionInput {
  workGraphId: string;
  ifMatchGraphRev: number;
  ifMatchWorkRev?: number;
  nextStatus?: string;
  nextPlanRev?: number;
  totalBudgetCapCents?: number;
}

export interface AppendAuditEventInput {
  id: string;
  tenantId: string;
  actorId: string;
  eventType: string;
  resourceType: string;
  resourceId: string;
  executionMode: ExecutionMode;
  internalSelfUseNotice?: string | null;
  retryInterceptionSupported?: boolean;
  externalCustomerDeliveryBlocked?: boolean;
  policyEpoch: number;
  controlEpoch: number;
  payload?: Record<string, unknown>;
}

/**
 * Verifies the read-only source ledger invariant on an opportunity row.
 */
export function assertSourceLedgerReadOnly(opportunity: OpportunityRow): void {
  if (!opportunity.sourceReadOnly) {
    throw new SourceLedgerReadOnlyError(
      opportunity.id,
      `Opportunity ${opportunity.id} violated source_read_only=true invariant`,
    );
  }
}

/**
 * Tenant-scoped read of a single opportunity.
 * Returns `null` if the opportunity does not exist in `scope.tenantId` OR if
 * `scope.authorizedOpportunityIds` / `scope.allowedProjectIds` excludes it
 * (uniform non-existence semantics to prevent cross-tenant / cross-opportunity leakage).
 */
export async function getOpportunity(
  db: AppDbOrTx,
  scope: TenantScope,
  opportunityId: string,
): Promise<OpportunityRow | null> {
  const tenantId = assertValidTenantScope(scope);

  if (
    scope.authorizedOpportunityIds !== undefined &&
    !scope.authorizedOpportunityIds.includes(opportunityId)
  ) {
    return null;
  }

  const rows = await db
    .select()
    .from(opportunities)
    .where(
      and(
        eq(opportunities.id, opportunityId),
        eq(opportunities.tenantId, tenantId),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  if (
    scope.projectId !== undefined &&
    row.projectId !== scope.projectId
  ) {
    return null;
  }

  if (
    scope.allowedProjectIds !== undefined &&
    !scope.allowedProjectIds.includes(row.projectId)
  ) {
    return null;
  }

  assertSourceLedgerReadOnly(row);
  return row;
}

/**
 * Tenant-scoped list of opportunities. Strictly bounded by `scope.tenantId`,
 * `scope.allowedProjectIds`, and `scope.authorizedOpportunityIds`.
 */
export async function listOpportunities(
  db: AppDbOrTx,
  scope: TenantScope,
  filter: { projectId?: string; opportunityIds?: readonly string[] } = {},
): Promise<OpportunityRow[]> {
  const tenantId = assertValidTenantScope(scope);

  const conditions = [eq(opportunities.tenantId, tenantId)];

  const effectiveProjectId = filter.projectId ?? scope.projectId;
  if (effectiveProjectId !== undefined) {
    if (
      scope.allowedProjectIds !== undefined &&
      !scope.allowedProjectIds.includes(effectiveProjectId)
    ) {
      return [];
    }
    conditions.push(eq(opportunities.projectId, effectiveProjectId));
  } else if (scope.allowedProjectIds !== undefined) {
    if (scope.allowedProjectIds.length === 0) return [];
    conditions.push(
      inArray(opportunities.projectId, [...scope.allowedProjectIds]),
    );
  }

  let effectiveOppIds: string[] | undefined;
  if (scope.authorizedOpportunityIds !== undefined) {
    effectiveOppIds =
      filter.opportunityIds !== undefined
        ? filter.opportunityIds.filter((id) =>
            scope.authorizedOpportunityIds!.includes(id),
          )
        : [...scope.authorizedOpportunityIds];
  } else if (filter.opportunityIds !== undefined) {
    effectiveOppIds = [...filter.opportunityIds];
  }

  if (effectiveOppIds !== undefined) {
    if (effectiveOppIds.length === 0) return [];
    conditions.push(inArray(opportunities.id, effectiveOppIds));
  }

  const rows = await db
    .select()
    .from(opportunities)
    .where(and(...conditions))
    .orderBy(asc(opportunities.id));

  for (const row of rows) {
    assertSourceLedgerReadOnly(row);
  }
  return rows;
}

/**
 * Tenant- and opportunity-scoped read-only evidence list.
 * Never returns evidence from another tenant or another opportunity.
 */
export async function listOpportunityEvidence(
  db: AppDbOrTx,
  scope: TenantScope,
  opportunityId: string,
  options: ListEvidenceOptions = {},
): Promise<OpportunityEvidenceRow[]> {
  const opp = await getOpportunity(db, scope, opportunityId);
  if (!opp) {
    return [];
  }

  const conditions = [
    eq(opportunityEvidence.tenantId, opp.tenantId),
    eq(opportunityEvidence.opportunityId, opp.id),
  ];

  if (options.evidenceVersion !== undefined) {
    conditions.push(
      eq(opportunityEvidence.evidenceVersion, options.evidenceVersion),
    );
  }

  if (!options.includeHiddenDependents) {
    conditions.push(eq(opportunityEvidence.isHiddenDependent, false));
  }

  return db
    .select()
    .from(opportunityEvidence)
    .where(and(...conditions))
    .orderBy(
      asc(opportunityEvidence.evidenceVersion),
      asc(opportunityEvidence.id),
    );
}

/**
 * Fetches an opportunity and its strictly scoped evidence snapshot for read-only verification.
 */
export async function getOpportunityWithEvidence(
  db: AppDbOrTx,
  scope: TenantScope,
  opportunityId: string,
  options: ListEvidenceOptions = {},
): Promise<OpportunityWithEvidenceSnapshot | null> {
  const opportunity = await getOpportunity(db, scope, opportunityId);
  if (!opportunity) return null;

  const evidence = await listOpportunityEvidence(db, scope, opportunity.id, {
    evidenceVersion: options.evidenceVersion ?? opportunity.evidenceVersion,
    includeHiddenDependents: options.includeHiddenDependents ?? false,
  });

  return { opportunity, evidence };
}

/**
 * Appends immutable versioned evidence to the opportunity source ledger.
 * Existing evidence rows are never mutated; duplicate digests raise `DuplicateSubmissionError`.
 */
export async function appendOpportunityEvidence(
  db: AppDbOrTx,
  scope: TenantScope,
  input: AppendEvidenceInput,
): Promise<OpportunityEvidenceRow> {
  assertOpportunityScope(
    scope,
    {
      tenantId: input.tenantId,
      opportunityId: input.opportunityId,
    },
    'appendOpportunityEvidence',
  );

  const opp = await getOpportunity(db, scope, input.opportunityId);
  if (!opp) {
    throw new ResourceNotFoundError();
  }

  try {
    const inserted = await db
      .insert(opportunityEvidence)
      .values({
        id: input.id,
        tenantId: input.tenantId,
        opportunityId: input.opportunityId,
        evidenceVersion: input.evidenceVersion,
        sourceTitle: input.sourceTitle,
        evidenceKind: input.evidenceKind,
        excerpt: input.excerpt,
        sha256Digest: input.sha256Digest,
        observedDate: input.observedDate,
        isExpired: input.isExpired ?? false,
        isHiddenDependent: input.isHiddenDependent ?? false,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new ResourceNotFoundError();
    }
    return row;
  } catch (err) {
    if (isPgErrorCode(err, '23505')) {
      throw new DuplicateSubmissionError({
        idempotencyKey: input.id,
        operationId: `${input.opportunityId}:v${input.evidenceVersion}:${input.sha256Digest}`,
        sameParamsHash: true,
        detail: `Duplicate evidence digest for ${input.opportunityId} v${input.evidenceVersion}`,
      });
    }
    throw err;
  }
}

/**
 * Optimistic concurrency (`If-Match`) evidence-version increment on an opportunity.
 * Preserves `source_read_only = true` while advancing `evidence_version` (and optionally
 * `policy_epoch`). Throws typed `VersionConflictError` (HTTP 412) when `If-Match` mismatches.
 */
export async function advanceOpportunityEvidenceVersion(
  db: AppDbOrTx,
  scope: TenantScope,
  input: AdvanceOpportunityVersionInput,
): Promise<OpportunityRow> {
  const tenantId = assertValidTenantScope(scope);

  if (
    scope.authorizedOpportunityIds !== undefined &&
    !scope.authorizedOpportunityIds.includes(input.opportunityId)
  ) {
    throw new ResourceNotFoundError();
  }

  const nextVersion = input.ifMatchEvidenceVersion + 1;

  const updated = await db
    .update(opportunities)
    .set({
      evidenceVersion: nextVersion,
      policyEpoch:
        input.nextPolicyEpoch !== undefined
          ? input.nextPolicyEpoch
          : sql`${opportunities.policyEpoch} + 1`,
      ...(input.status !== undefined ? { status: input.status } : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(opportunities.id, input.opportunityId),
        eq(opportunities.tenantId, tenantId),
        eq(opportunities.evidenceVersion, input.ifMatchEvidenceVersion),
        eq(opportunities.sourceReadOnly, true),
      ),
    )
    .returning();

  const row = updated[0];
  if (row) {
    return row;
  }

  const current = await getOpportunity(db, scope, input.opportunityId);
  if (!current) {
    throw new ResourceNotFoundError();
  }

  throw new VersionConflictError({
    resourceType: 'opportunity',
    resourceId: input.opportunityId,
    expectedVersion: input.ifMatchEvidenceVersion,
    actualVersion: current.evidenceVersion,
  });
}

export async function listReleasesForOpportunity(
  db: AppDbOrTx,
  scope: TenantScope,
  opportunityId: string,
  options: { authorizedReleaseIds?: readonly string[]; status?: string } = {},
): Promise<ReleaseRow[]> {
  const opp = await getOpportunity(db, scope, opportunityId);
  if (!opp) return [];

  const conditions = [
    eq(releases.tenantId, opp.tenantId),
    eq(releases.opportunityId, opp.id),
  ];

  if (options.authorizedReleaseIds !== undefined) {
    if (options.authorizedReleaseIds.length === 0) return [];
    conditions.push(inArray(releases.id, [...options.authorizedReleaseIds]));
  }

  if (options.status !== undefined) {
    conditions.push(eq(releases.status, options.status));
  }

  return db
    .select()
    .from(releases)
    .where(and(...conditions))
    .orderBy(asc(releases.id));
}

export async function getReleaseById(
  db: AppDbOrTx,
  scope: TenantScope,
  releaseId: string,
): Promise<ReleaseRow | null> {
  const tenantId = assertValidTenantScope(scope);

  const rows = await db
    .select()
    .from(releases)
    .where(and(eq(releases.id, releaseId), eq(releases.tenantId, tenantId)))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  if (
    scope.authorizedOpportunityIds !== undefined &&
    !scope.authorizedOpportunityIds.includes(row.opportunityId)
  ) {
    return null;
  }
  if (
    scope.allowedProjectIds !== undefined &&
    !scope.allowedProjectIds.includes(row.projectId)
  ) {
    return null;
  }
  return row;
}

export async function createRelease(
  db: AppDbOrTx,
  scope: TenantScope,
  input: CreateReleaseInput,
): Promise<ReleaseRow> {
  assertOpportunityScope(
    scope,
    {
      tenantId: input.tenantId,
      opportunityId: input.opportunityId,
      projectId: input.projectId,
    },
    'createRelease',
  );

  try {
    const inserted = await db
      .insert(releases)
      .values({
        id: input.id,
        tenantId: input.tenantId,
        projectId: input.projectId,
        opportunityId: input.opportunityId,
        issuer: 'main_ts_control_plane',
        serviceName: input.serviceName,
        requiredInputs: input.requiredInputs,
        deliverableScope: input.deliverableScope,
        threeFieldValueDigest: input.threeFieldValueDigest,
        approverUserId: input.approverUserId,
        reviewerUserId: input.reviewerUserId,
        smeSinglePersonMode: input.smeSinglePersonMode,
        selfReviewMarker: input.selfReviewMarker,
        singlePersonModeOptInAt: input.singlePersonModeOptInAt,
        confirmationStage1At: input.confirmationStage1At,
        confirmationStage2At: input.confirmationStage2At,
        purpose: input.purpose,
        evidenceVersion: input.evidenceVersion,
        policyEpoch: input.policyEpoch,
        status: input.status ?? 'active',
        issuedAt: input.issuedAt ?? new Date(),
        expiresAt: input.expiresAt,
      })
      .returning();

    const row = inserted[0];
    if (!row) throw new ResourceNotFoundError();
    return row;
  } catch (err) {
    if (isPgErrorCode(err, '23505')) {
      throw new DuplicateSubmissionError({
        idempotencyKey: input.id,
        operationId: input.id,
        sameParamsHash: true,
        detail: `Duplicate release id=${input.id}`,
      });
    }
    throw err;
  }
}

export async function listArtifactsForOpportunity(
  db: AppDbOrTx,
  scope: TenantScope,
  opportunityId: string,
  options: {
    authorizedReleaseIds?: readonly string[];
    includeHiddenFromOperator?: boolean;
  } = {},
): Promise<ArtifactRow[]> {
  const opp = await getOpportunity(db, scope, opportunityId);
  if (!opp) return [];

  const conditions = [
    eq(artifacts.tenantId, opp.tenantId),
    eq(artifacts.opportunityId, opp.id),
  ];

  if (options.authorizedReleaseIds !== undefined) {
    if (options.authorizedReleaseIds.length === 0) return [];
    conditions.push(
      inArray(artifacts.releaseId, [...options.authorizedReleaseIds]),
    );
  }

  if (!options.includeHiddenFromOperator) {
    conditions.push(eq(artifacts.isHiddenFromOperator, false));
  }

  return db
    .select()
    .from(artifacts)
    .where(and(...conditions))
    .orderBy(asc(artifacts.id));
}

export async function getArtifactById(
  db: AppDbOrTx,
  scope: TenantScope,
  artifactId: string,
  options: { includeHiddenFromOperator?: boolean } = {},
): Promise<ArtifactRow | null> {
  const tenantId = assertValidTenantScope(scope);

  const rows = await db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.id, artifactId), eq(artifacts.tenantId, tenantId)))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  if (!options.includeHiddenFromOperator && row.isHiddenFromOperator) {
    return null;
  }
  if (
    scope.authorizedOpportunityIds !== undefined &&
    !scope.authorizedOpportunityIds.includes(row.opportunityId)
  ) {
    return null;
  }
  if (
    scope.allowedProjectIds !== undefined &&
    !scope.allowedProjectIds.includes(row.projectId)
  ) {
    return null;
  }
  return row;
}

export async function createArtifact(
  db: AppDbOrTx,
  scope: TenantScope,
  input: CreateArtifactInput,
): Promise<ArtifactRow> {
  assertOpportunityScope(
    scope,
    {
      tenantId: input.tenantId,
      opportunityId: input.opportunityId,
      projectId: input.projectId,
    },
    'createArtifact',
  );

  try {
    const inserted = await db
      .insert(artifacts)
      .values({
        id: input.id,
        tenantId: input.tenantId,
        projectId: input.projectId,
        opportunityId: input.opportunityId,
        releaseId: input.releaseId,
        artifactKind: input.artifactKind,
        version: input.version,
        sha256Digest: input.sha256Digest,
        byteLength: input.byteLength,
        storageZone: 'isolated_immutable_vault',
        evidenceVersion: input.evidenceVersion,
        policyEpoch: input.policyEpoch,
        approvalStatus: input.approvalStatus ?? 'draft_pending_review',
        isHiddenFromOperator: input.isHiddenFromOperator ?? false,
      })
      .returning();

    const row = inserted[0];
    if (!row) throw new ResourceNotFoundError();
    return row;
  } catch (err) {
    if (isPgErrorCode(err, '23505')) {
      throw new DuplicateSubmissionError({
        idempotencyKey: input.id,
        operationId: `${input.releaseId}:v${input.version}`,
        sameParamsHash: true,
        detail: `Duplicate artifact id or (releaseId, version) for ${input.id}`,
      });
    }
    throw err;
  }
}

export async function getWorkGraph(
  db: AppDbOrTx,
  scope: TenantScope,
  workGraphId: string,
): Promise<WorkGraphRow | null> {
  const tenantId = assertValidTenantScope(scope);

  const rows = await db
    .select()
    .from(workGraphs)
    .where(
      and(eq(workGraphs.id, workGraphId), eq(workGraphs.tenantId, tenantId)),
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  if (
    scope.allowedProjectIds !== undefined &&
    !scope.allowedProjectIds.includes(row.projectId)
  ) {
    return null;
  }
  return row;
}

export async function listWorkGraphs(
  db: AppDbOrTx,
  scope: TenantScope,
  filter: { projectId?: string } = {},
): Promise<WorkGraphRow[]> {
  const tenantId = assertValidTenantScope(scope);
  const conditions = [eq(workGraphs.tenantId, tenantId)];

  const effectiveProject = filter.projectId ?? scope.projectId;
  if (effectiveProject !== undefined) {
    if (
      scope.allowedProjectIds !== undefined &&
      !scope.allowedProjectIds.includes(effectiveProject)
    ) {
      return [];
    }
    conditions.push(eq(workGraphs.projectId, effectiveProject));
  } else if (scope.allowedProjectIds !== undefined) {
    if (scope.allowedProjectIds.length === 0) return [];
    conditions.push(
      inArray(workGraphs.projectId, [...scope.allowedProjectIds]),
    );
  }

  return db
    .select()
    .from(workGraphs)
    .where(and(...conditions))
    .orderBy(asc(workGraphs.id));
}

/**
 * Optimistic concurrency (`If-Match`) update for `work_graphs`.
 * Returns typed `VersionConflictError` (412) when `graphRev` or `workRev` mismatches.
 */
export async function updateWorkGraphRevision(
  db: AppDbOrTx,
  scope: TenantScope,
  input: UpdateWorkGraphRevisionInput,
): Promise<WorkGraphRow> {
  const tenantId = assertValidTenantScope(scope);

  const conditions = [
    eq(workGraphs.id, input.workGraphId),
    eq(workGraphs.tenantId, tenantId),
    eq(workGraphs.graphRev, input.ifMatchGraphRev),
  ];

  if (input.ifMatchWorkRev !== undefined) {
    conditions.push(eq(workGraphs.workRev, input.ifMatchWorkRev));
  }

  const updated = await db
    .update(workGraphs)
    .set({
      graphRev: input.ifMatchGraphRev + 1,
      ...(input.nextPlanRev !== undefined
        ? { planRev: input.nextPlanRev }
        : {}),
      ...(input.nextStatus !== undefined ? { status: input.nextStatus } : {}),
      ...(input.totalBudgetCapCents !== undefined
        ? { totalBudgetCapCents: input.totalBudgetCapCents }
        : {}),
      updatedAt: new Date(),
    })
    .where(and(...conditions))
    .returning();

  const row = updated[0];
  if (row) return row;

  const existing = await getWorkGraph(db, scope, input.workGraphId);
  if (!existing) {
    throw new ResourceNotFoundError();
  }

  throw new VersionConflictError({
    resourceType: 'work_graph',
    resourceId: input.workGraphId,
    expectedVersion: input.ifMatchGraphRev,
    actualVersion: existing.graphRev,
  });
}

/**
 * Appends a tenant-scoped immutable audit event, enforcing the mandatory BYOS
 * internal self-use notice and guardrails via `ExecutionAuditMetadataSchema`.
 */
export async function appendAuditEvent(
  db: AppDbOrTx,
  scope: TenantScope,
  input: AppendAuditEventInput,
): Promise<AuditEventRow> {
  assertTenantScope(scope, input.tenantId, 'appendAuditEvent');

  const isByos = input.executionMode === 'byos_internal_self_use';
  const internalSelfUseNotice = isByos
    ? (input.internalSelfUseNotice ?? INTERNAL_SELF_USE_NOTICE)
    : (input.internalSelfUseNotice ?? null);
  const retryInterceptionSupported = isByos
    ? (input.retryInterceptionSupported ?? false)
    : (input.retryInterceptionSupported ?? true);
  const externalCustomerDeliveryBlocked = isByos
    ? (input.externalCustomerDeliveryBlocked ?? true)
    : (input.externalCustomerDeliveryBlocked ?? false);

  ExecutionAuditMetadataSchema.parse({
    auditEventId: input.id,
    tenantId: input.tenantId,
    actorId: input.actorId,
    executionMode: input.executionMode,
    internalSelfUseNotice,
    retryInterceptionSupported,
    externalCustomerDeliveryBlocked,
    policyEpoch: input.policyEpoch,
    controlEpoch: input.controlEpoch,
    recordedAt: new Date().toISOString(),
  });

  const inserted = await db
    .insert(auditEvents)
    .values({
      id: input.id,
      tenantId: input.tenantId,
      actorId: input.actorId,
      eventType: input.eventType,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      executionMode: input.executionMode,
      internalSelfUseNotice,
      retryInterceptionSupported,
      externalCustomerDeliveryBlocked,
      policyEpoch: input.policyEpoch,
      controlEpoch: input.controlEpoch,
      payload: input.payload ?? {},
    })
    .returning();

  const row = inserted[0];
  if (!row) throw new ResourceNotFoundError();
  return row;
}

export async function listAuditEvents(
  db: AppDbOrTx,
  scope: TenantScope,
  filter: { resourceType?: string; resourceId?: string; limit?: number } = {},
): Promise<AuditEventRow[]> {
  const tenantId = assertValidTenantScope(scope);
  const conditions = [eq(auditEvents.tenantId, tenantId)];

  if (filter.resourceType !== undefined) {
    conditions.push(eq(auditEvents.resourceType, filter.resourceType));
  }
  if (filter.resourceId !== undefined) {
    conditions.push(eq(auditEvents.resourceId, filter.resourceId));
  }

  return db
    .select()
    .from(auditEvents)
    .where(and(...conditions))
    .orderBy(desc(auditEvents.createdAt), asc(auditEvents.id))
    .limit(filter.limit ?? 100);
}
