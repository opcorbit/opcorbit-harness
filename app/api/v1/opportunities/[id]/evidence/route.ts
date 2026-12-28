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
import { getArtifactVault } from '@/artifacts';
import { getDeliverableStore } from '@/domain/marketing';
import { getReleaseStore } from '@/domain/releases';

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

  const result = runtime.supplementEvidence({
    actor,
    opportunityId: id,
    sourceTitle: parsed.data.sourceTitle,
    excerpt: parsed.data.excerpt,
    observedDate: parsed.data.observedDate,
    expired: parsed.data.expired,
    verifiesBuyerRole: parsed.data.verifiesBuyerRole,
  });

  if (!result) {
    return uniformNotFoundResponse(requestId);
  }

  // Synchronize updated opportunity (evidenceVersion, policyEpoch, buyerVerified) & dependent invalidations to ReleaseStore / DeliverableStore / Vault
  const deliverableStore = getDeliverableStore();
  const releaseStore = getReleaseStore();
  const vault = getArtifactVault();
  const nowIso = result.opportunity.updatedAt;
  const relOpp = releaseStore.opportunities.get(id);
  if (relOpp) {
    relOpp.evidenceVersion = result.opportunity.evidenceVersion;
    relOpp.policyEpoch = result.opportunity.policyEpoch;
    relOpp.buyerVerified = result.opportunity.buyerVerified;
    relOpp.updatedAt = nowIso;
    if (result.opportunity.buyerVerified) {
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

  // P0-B + P0-E + P1-6: Persist opportunity_evidence + opportunity + bumped control_epochs +
  // invalidated releases/drafts/artifacts + idempotency in ONE atomic PostgreSQL 18 transaction!
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    opp.opportunityId,
  );
  if (relOpp) {
    relOpp.controlEpoch = controlEpoch;
  }

  const response = apiSuccessResponse({
    status: 201,
    requestId,
    operationId,
    etagVersion: result.opportunity.evidenceVersion,
    meta: buildDefaultMeta({
      workRev: result.opportunity.evidenceVersion,
      policyEpoch: result.opportunity.policyEpoch,
      controlEpoch,
      allowedActions: ['view_opportunity', 'reapprove_release_03_to_04'],
      blockingReasons: ['evidence_revised_reapproval_required'],
    }),
    data: {
      evidence: result.evidence,
      opportunity: runtime.projectOpportunityForActor(actor, result.opportunity),
      authorizedProjection: result.authorizedProjection,
    },
  });

  const clonedBody = (await response.clone().json()) as Record<string, unknown>;
  const idemRec = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: ifMatch.version,
    outcomeStatus: 'completed' as const,
    status: 201,
    body: clonedBody,
    etagVersion: result.opportunity.evidenceVersion,
    createdAt: new Date().toISOString(),
  };

  try {
    await withCorePersistenceTransaction(runtime, async (tx) => {
      await tx.upsertOpportunity(result.opportunity);
      await tx.insertOpportunityEvidence({
        evidenceId: result.evidence.evidenceId,
        tenantId: result.opportunity.tenantId,
        opportunityId: result.opportunity.opportunityId,
        evidenceVersion: result.evidence.evidenceVersion,
        sourceTitle: result.evidence.sourceTitle,
        evidenceKind: parsed.data.verifiesBuyerRole
          ? 'buyer_verification'
          : 'supplemented_evidence',
        excerpt: result.evidence.excerpt,
        digest: result.evidence.digest,
        observedDate: result.evidence.observedDate,
        expired: result.evidence.expired,
        isHiddenDependent: result.evidence.isHiddenDependent,
        createdAt: nowIso,
      });
      await tx.appendControlEpoch({
        tenantId: actor.tenantId,
        opportunityId: opp.opportunityId,
        epochValue: controlEpoch,
        actorId: actor.actorId,
        reason: 'evidence_supplemented',
      });
      for (const rel of releaseStore.releases.values()) {
        if (rel.record.opportunityId === id) {
          await tx.upsertRelease(rel);
        }
      }
      for (const draft of deliverableStore.drafts.values()) {
        if (draft.record.opportunityId === id) {
          await tx.upsertDeliverableDraft(draft);
        }
      }
      for (const artId of result.backendInvalidation.allInvalidatedArtifactIds) {
        const entry = vault.getEntrySnapshot(artId);
        if (entry) await tx.upsertArtifact(entry);
      }
      await tx.upsertIdempotency(idemRec);
    });
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  runtime.recordIdempotency(idemRec);
  return response;
}
