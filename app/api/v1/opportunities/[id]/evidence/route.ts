import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
  withCorePersistenceTransaction,
} from '@/http';
import { getArtifactVault, type StoredArtifactEntry } from '@/artifacts';
import { getDeliverableStore, type ManagedDeliverableDraft } from '@/domain/marketing';
import { getReleaseStore, type ManagedReleaseRecord } from '@/domain/releases';

export const dynamic = 'force-dynamic';

const SupplementEvidenceBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  sourceTitle: z.string().min(1).max(200),
  excerpt: z.string().min(1).max(2000),
  observedDate: z.string().min(8).max(32).optional(),
  expired: z.boolean().optional(),
  verifiesBuyerRole: z.boolean().optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const opp = runtime.getAuthorizedOpportunity(actor, id);

  if (!opp) {
    // G05: uniform 404 for unauthorized or nonexistent opportunity
    return uniformNotFoundResponse(requestId);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid JSON request body',
      requestId,
    });
  }

  const parsed = SupplementEvidenceBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid evidence payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `opportunity:${id}:evidence:post`;
  const paramsHash = computeCanonicalParamsHash({
    opportunityId: id,
    sourceTitle: parsed.data.sourceTitle,
    excerpt: parsed.data.excerpt,
    observedDate: parsed.data.observedDate ?? null,
    expired: parsed.data.expired ?? false,
  });

  // Check idempotency BEFORE If-Match so exact retries replay cleanly even after version bumped
  const idem = runtime.checkIdempotency({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
  });

  if (idem.kind === 'conflict') {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: idem.reason,
      requestId,
      operationId,
    });
  }

  if (idem.kind === 'replay') {
    return NextResponse.json(idem.record.body, {
      status: idem.record.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  // Enforce If-Match optimistic concurrency check (412 on missing/mismatch)
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state !== 'valid' || ifMatch.version !== opp.evidenceVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${opp.evidenceVersion}"`,
      requestId,
      operationId,
    });
  }

  // Grok P0-2 + Grok P1-4 + Codex P1-02: Commit-Before-Publish!
  // Stage evidence & opportunity updates WITHOUT mutating live memory or bumping controlPlane
  // until PG18 COMMIT succeeds.
  const staged = runtime.stageSupplementEvidence({
    actor,
    opportunityId: id,
    sourceTitle: parsed.data.sourceTitle,
    excerpt: parsed.data.excerpt,
    observedDate: parsed.data.observedDate,
    expired: parsed.data.expired,
    verifiesBuyerRole: parsed.data.verifiesBuyerRole,
  });

  if (!staged) {
    return uniformNotFoundResponse(requestId);
  }

  const deliverableStore = getDeliverableStore();
  const releaseStore = getReleaseStore();
  const vault = getArtifactVault();
  const nowIso = staged.now;
  const controlEpoch = staged.nextControlEpoch;

  // Stage dependent invalidated releases, drafts, and artifacts (live stores untouched!)
  const stagedReleasesToPersist: ManagedReleaseRecord[] = [];
  for (const rel of releaseStore.releases.values()) {
    if (rel.record.opportunityId === id) {
      const stagedRel = structuredClone(rel);
      if (
        stagedRel.record.evidenceVersion < staged.stagedOpportunity.evidenceVersion &&
        stagedRel.record.status === 'active'
      ) {
        stagedRel.record.status = 'invalidated';
        stagedRel.record.invalidatedAt =
          stagedRel.record.invalidatedAt ?? nowIso;
        stagedRel.revocationReason = 'evidence_revised';
        stagedRel.version += 1;
      }
      stagedReleasesToPersist.push(stagedRel);
    }
  }
  const stagedDraftsToPersist: Array<{
    draft: ManagedDeliverableDraft;
    artifact: StoredArtifactEntry | null;
  }> = [];
  const persistedArtifactIds = new Set<string>();
  for (const draft of deliverableStore.drafts.values()) {
    if (draft.record.opportunityId === id) {
      const stagedDraft = structuredClone(draft);
      stagedDraft.record.status = 'invalidated';
      stagedDraft.record.updatedAt = nowIso;
      let stagedArt = stagedDraft.record.artifactId
        ? vault.getEntrySnapshot(stagedDraft.record.artifactId)
        : null;
      if (stagedArt) {
        stagedArt = structuredClone(stagedArt);
        stagedArt.record.approvalStatus = 'invalidated';
        stagedArt.revokedAt = stagedArt.revokedAt ?? nowIso;
        stagedArt.revocationReason =
          stagedArt.revocationReason ?? 'evidence_revised';
        persistedArtifactIds.add(stagedArt.record.artifactId);
      }
      stagedDraftsToPersist.push({ draft: stagedDraft, artifact: stagedArt });
    }
  }
  const extraStagedArtifacts: StoredArtifactEntry[] = [];
  for (const art of opp.artifacts) {
    if (persistedArtifactIds.has(art.artifactId)) continue;
    const entry = vault.getEntrySnapshot(art.artifactId);
    if (entry) {
      const stagedEntry = structuredClone(entry);
      stagedEntry.record.approvalStatus = 'invalidated';
      stagedEntry.revokedAt = stagedEntry.revokedAt ?? nowIso;
      stagedEntry.revocationReason =
        stagedEntry.revocationReason ?? 'evidence_revised';
      extraStagedArtifacts.push(stagedEntry);
    }
  }

  // Project staged opportunity & authorized invalidation for response
  const stagedOppForProj = structuredClone(staged.stagedOpportunity);
  for (const rel of stagedOppForProj.releases) {
    if (rel.status === 'active') rel.status = 'invalidated';
  }
  for (const art of stagedOppForProj.artifacts) {
    art.approvalStatus = 'invalidated';
  }
  const projectedOpp = runtime.projectOpportunityForActor(
    actor,
    stagedOppForProj,
  );
  projectedOpp.controlEpoch = controlEpoch;

  const authorizedProjection = runtime.projectInvalidationForActor(
    actor,
    stagedOppForProj,
  );

  const preparedResponse = apiSuccessResponse({
    status: 201,
    requestId,
    operationId,
    etagVersion: staged.stagedOpportunity.evidenceVersion,
    meta: buildDefaultMeta({
      workRev: staged.stagedOpportunity.evidenceVersion,
      policyEpoch: staged.stagedOpportunity.policyEpoch,
      controlEpoch,
      allowedActions: ['view_opportunity', 'reapprove_release_03_to_04'],
      blockingReasons: ['evidence_revised_reapproval_required'],
    }),
    data: {
      evidence: staged.evidence,
      opportunity: projectedOpp,
      authorizedProjection,
    },
  });

  // Persist the serialized receipt and give the caller a fresh body after commit.
  const responseBody = await preparedResponse.text();
  const idemRec = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: ifMatch.version,
    outcomeStatus: 'completed' as const,
    status: preparedResponse.status,
    body: JSON.parse(responseBody) as Record<string, unknown>,
    etagVersion: staged.stagedOpportunity.evidenceVersion,
    createdAt: new Date().toISOString(),
  };

  let pgReplayBody: Record<string, unknown> | null = null;
  let pgReplayStatus = 201;
  let pgReplayEtag: number | undefined;

  try {
    // Canonical lock order (Grok P1-9):
    // 1. command_idempotency -> 2. opportunities FOR UPDATE -> 3. releases -> 4. deliverable_drafts/artifacts -> 5. control_epochs -> 6. finalize
    await withCorePersistenceTransaction(runtime, async (tx) => {
      const pgRes = await tx.reserveIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: ifMatch.version,
        createdAt: nowIso,
      });
      if (pgRes.kind === 'replay') {
        pgReplayBody = pgRes.record.body;
        pgReplayStatus = pgRes.record.status;
        pgReplayEtag = pgRes.record.etagVersion;
        return;
      }

      await tx.assertOpportunityEvidenceVersion(id, ifMatch.version);
      await tx.upsertOpportunity(staged.stagedOpportunity, {
        expectedEvidenceVersion: staged.previousEvidenceVersion,
      });
      await tx.insertOpportunityEvidence({
        evidenceId: staged.evidence.evidenceId,
        tenantId: staged.stagedOpportunity.tenantId,
        opportunityId: staged.stagedOpportunity.opportunityId,
        evidenceVersion: staged.evidence.evidenceVersion,
        sourceTitle: staged.evidence.sourceTitle,
        evidenceKind: parsed.data.verifiesBuyerRole
          ? 'buyer_verification'
          : 'supplemented_evidence',
        excerpt: staged.evidence.excerpt,
        digest: staged.evidence.digest,
        observedDate: staged.evidence.observedDate,
        expired: staged.evidence.expired,
        isHiddenDependent: staged.evidence.isHiddenDependent,
        createdAt: nowIso,
      });
      for (const stagedRel of stagedReleasesToPersist) {
        await tx.upsertRelease(stagedRel);
      }
      for (const item of stagedDraftsToPersist) {
        await tx.upsertDeliverableDraft(item.draft, {
          skipParentReleaseUpsert: true,
          stagedArtifactEntry: item.artifact,
        });
      }
      for (const stagedEntry of extraStagedArtifacts) {
        await tx.upsertArtifact(stagedEntry, {
          skipParentReleaseUpsert: true,
        });
      }
      await tx.appendControlEpoch({
        tenantId: actor.tenantId,
        opportunityId: opp.opportunityId,
        epochValue: controlEpoch,
        actorId: actor.actorId,
        reason: 'evidence_supplemented',
      });
      await tx.finalizeIdempotency(idemRec);
    });
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  if (pgReplayBody !== null) {
    return NextResponse.json(pgReplayBody, {
      status: pgReplayStatus,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
        ...(pgReplayEtag !== undefined ? { ETag: `"v${pgReplayEtag}"` } : {}),
      },
    });
  }

  // Publish into live memory & controlPlane ONLY AFTER PG18 COMMIT succeeded!
  const published = runtime.publishSupplementedEvidence({
    actor,
    opportunityId: id,
    evidence: staged.evidence,
    buyerVerified: staged.stagedOpportunity.buyerVerified,
    previousEvidenceVersion: staged.previousEvidenceVersion,
    nextEvidenceVersion: staged.stagedOpportunity.evidenceVersion,
    now: nowIso,
  });
  const relOpp = releaseStore.opportunities.get(id);
  if (relOpp && published) {
    relOpp.evidenceVersion = published.opportunity.evidenceVersion;
    relOpp.policyEpoch = published.opportunity.policyEpoch;
    relOpp.buyerVerified = published.opportunity.buyerVerified;
    relOpp.updatedAt = nowIso;
    relOpp.controlEpoch = controlEpoch;
    if (published.opportunity.buyerVerified) {
      relOpp.missingEvidence = relOpp.missingEvidence.filter(
        (m) => !m.blocksStage04Release,
      );
    }
    for (const rel of releaseStore.releases.values()) {
      if (
        rel.record.tenantId === relOpp.tenantId &&
        rel.record.opportunityId === id &&
        rel.record.evidenceVersion < relOpp.evidenceVersion &&
        rel.record.status === 'active'
      ) {
        rel.record.status = 'invalidated';
        rel.record.invalidatedAt = rel.record.invalidatedAt ?? nowIso;
        rel.revocationReason = 'evidence_revised';
        rel.version += 1;
      }
    }
    deliverableStore.invalidateByOpportunity(id, 'evidence_revised', nowIso);
    vault.invalidateByOpportunity(id, 'evidence_revised', nowIso);
  }

  runtime.recordIdempotency(idemRec);
  return new NextResponse(responseBody, {
    status: preparedResponse.status,
    headers: preparedResponse.headers,
  });
}
