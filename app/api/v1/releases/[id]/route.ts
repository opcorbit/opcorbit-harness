import { NextResponse } from 'next/server';
import { FrontendAuthorizedProjectionSchema } from '@contracts/opportunity';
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
  withCorePersistenceTransaction,
  idempotencyKeyRequiredResponse,
} from '@/http';
import { getArtifactVault, type StoredArtifactEntry } from '@/artifacts';
import { getReleaseStore } from '@/domain/releases';
import { getDeliverableStore, type ManagedDeliverableDraft } from '@/domain/marketing';
import { getDeviceTrustService } from '@/policy';

export const dynamic = 'force-dynamic';

/**
 * G05 Constant-Work Release Lookup:
 * Unauthorized existing releaseId and nonexistent releaseId return byte-identical
 * 404 responses with normalized constant work.
 */
export async function GET(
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

  getDeliverableStore();
  const releaseStore = getReleaseStore();
  const { id } = await context.params;
  const { actor } = auth.context;

  const lookup = releaseStore.lookupReleaseConstantWork(actor, id, requestId);
  if (!lookup.foundAndAuthorized) {
    return new NextResponse(lookup.serializedBody, {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const release = lookup.value;
  return apiSuccessResponse({
    requestId,
    etagVersion: release.version,
    meta: buildDefaultMeta({
      workRev: release.record.evidenceVersion,
      policyEpoch: release.record.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(
        actor.tenantId,
        release.record.opportunityId,
      ),
      allowedActions:
        release.record.status === 'active'
          ? ['generate_brand_onepager_04', 'revoke_release']
          : ['reverify_opportunity_03'],
      blockingReasons:
        release.record.status === 'active' ? [] : [`release_${release.record.status}`],
    }),
    data: {
      release,
    },
  });
}

export async function DELETE(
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

  getDeliverableStore();
  const releaseStore = getReleaseStore();
  const { id } = await context.params;
  const { actor } = auth.context;

  const lookup = releaseStore.lookupReleaseConstantWork(actor, id, requestId);
  if (!lookup.foundAndAuthorized) {
    return new NextResponse(lookup.serializedBody, {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const operationId = extractOperationId(request);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `releases:${id}:delete`;
  const paramsHash = computeCanonicalParamsHash({ releaseId: id, action: 'revoke' });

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
      },
    });
  }

  const ifMatchHeader = request.headers.get('if-match');
  if (ifMatchHeader !== null) {
    const parsedIfMatch = parseIfMatchVersion(ifMatchHeader);
    if (
      parsedIfMatch.state !== 'valid' ||
      parsedIfMatch.version !== lookup.value.version
    ) {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected "v${lookup.value.version}"`,
        requestId,
        operationId,
      });
    }
  }

  // Grok P0-2: Commit-Before-Publish for DELETE /api/v1/releases/:id!
  const staged = releaseStore.stageRevokeRelease({
    actor,
    releaseId: id,
    reason: 'release_revoked',
  });

  if (!staged.ok) {
    return new NextResponse(
      lookup.foundAndAuthorized
        ? JSON.stringify(releaseStore.getUniformNotFound(requestId))
        : '',
      {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const oppId = staged.stagedOpportunity.opportunityId;
  const currentExactEpoch =
    runtime.controlPlane.getExactPartitionEpoch?.(actor.tenantId, oppId) ??
    runtime.controlPlane.getControlEpoch(actor.tenantId, oppId);
  const bumpedEpoch = currentExactEpoch + 1;
  staged.stagedOpportunity.controlEpoch = bumpedEpoch;

  const deliverableStore = getDeliverableStore();
  const vault = getArtifactVault();
  const stagedDrafts: Array<{
    draft: ManagedDeliverableDraft;
    artifact: StoredArtifactEntry | null;
  }> = [];
  for (const draft of deliverableStore.drafts.values()) {
    if (draft.record.releaseId === id) {
      const s = structuredClone(draft);
      s.record.status = 'invalidated';
      s.record.updatedAt = staged.now;
      let art = s.record.artifactId
        ? vault.getEntrySnapshot(s.record.artifactId)
        : null;
      if (art) {
        art = structuredClone(art);
        art.record.approvalStatus = 'invalidated';
        art.revokedAt = art.revokedAt ?? staged.now;
        art.revocationReason = art.revocationReason ?? staged.reason;
      }
      stagedDrafts.push({ draft: s, artifact: art });
    }
  }
  const rawInvalidatedArtifactIds = stagedDrafts
    .map((d) => d.artifact?.record.artifactId)
    .filter((x): x is string => Boolean(x));
  const invalidatedArtifactIds =
    actor.role === 'sme_owner'
      ? [...rawInvalidatedArtifactIds].sort()
      : rawInvalidatedArtifactIds.filter((artId) => !artId.includes('hidden')).sort();

  const response = apiSuccessResponse({
    requestId,
    operationId,
    etagVersion: staged.stagedRelease.version,
    meta: buildDefaultMeta({
      workRev: staged.stagedOpportunity.evidenceVersion,
      policyEpoch: staged.stagedOpportunity.policyEpoch,
      controlEpoch: bumpedEpoch,
      allowedActions: ['reverify_opportunity_03'],
      blockingReasons: ['release_revoked'],
    }),
    data: {
      release: staged.stagedRelease,
      authorizedProjection: FrontendAuthorizedProjectionSchema.parse({
        viewerActorId: actor.actorId,
        tenantId: staged.stagedOpportunity.tenantId,
        opportunityId: oppId,
        evidenceVersion: staged.stagedOpportunity.evidenceVersion,
        policyEpoch: staged.stagedOpportunity.policyEpoch,
        authorizedInvalidatedReleaseIds: [id],
        authorizedInvalidatedArtifactIds: invalidatedArtifactIds,
        authorizedVisibleInvalidatedCount: 1 + invalidatedArtifactIds.length,
        blockedActions: ['download_artifact', 'export_stage_04_deliverable'],
        nextRecommendedAction: '复核最新证据并重新签发 03→04 摘要许可',
        hiddenDependencyMetadataPresent: false,
      }),
      offlineCopyNotice:
        '已撤回或失效的放行版本与线上链接立即作废；任何已下载到本地的离线副本须视为作废并重新核验。',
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
    expectedVersion: lookup.value.version,
    outcomeStatus: 'completed' as const,
    status: 200,
    body: clonedBody,
    etagVersion: staged.stagedRelease.version,
    createdAt: staged.now,
  };

  let pgReplayBody: Record<string, unknown> | null = null;
  let pgReplayStatus = 200;
  try {
    await withCorePersistenceTransaction(runtime, async (tx) => {
      const pgRes = await tx.reserveIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: lookup.value.version,
        createdAt: staged.now,
      });
      if (pgRes.kind === 'replay') {
        pgReplayBody = pgRes.record.body;
        pgReplayStatus = pgRes.record.status;
        return;
      }
      await tx.upsertOpportunity(staged.stagedOpportunity);
      await tx.lockReleaseForUpdate(id);
      await tx.upsertRelease(staged.stagedRelease);
      for (const item of stagedDrafts) {
        await tx.upsertDeliverableDraft(item.draft, {
          skipParentReleaseUpsert: true,
          stagedArtifactEntry: item.artifact,
        });
      }
      await tx.cascadeInvalidateDualDeviceResources({
        tenantId: actor.tenantId,
        releaseIds: [id],
        draftIds: stagedDrafts.map((d) => d.draft.record.draftId),
        controlEpoch: bumpedEpoch,
        updatedAt: staged.now,
      });
      await tx.appendControlEpoch({
        tenantId: actor.tenantId,
        opportunityId: oppId,
        epochValue: bumpedEpoch,
        actorId: actor.actorId,
        reason: staged.reason,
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
      },
    });
  }

  // Publish committed revocation into live stores & controlPlane ONLY AFTER PG18 COMMIT succeeded!
  releaseStore.revokeRelease({
    actor,
    releaseId: id,
    reason: staged.reason,
    now: staged.now,
  });
  runtime.hydrateOpportunityFromPersisted({
    opportunityId: oppId,
    evidenceVersion: staged.stagedOpportunity.evidenceVersion,
    policyEpoch: staged.stagedOpportunity.policyEpoch,
    buyerVerified: staged.stagedOpportunity.buyerVerified,
    updatedAt: staged.now,
  });
  const rtOppDel = runtime.opportunities.get(oppId);
  if (rtOppDel) {
    for (const rel of rtOppDel.releases) {
      if (rel.releaseId === id) rel.status = 'revoked';
    }
    for (const art of rtOppDel.artifacts) {
      if (art.releaseId === id) art.approvalStatus = 'invalidated';
    }
  }
  getDeviceTrustService().cascadeInvalidateResources({
    tenantId: actor.tenantId,
    releaseIds: [id],
    draftIds: stagedDrafts.map((d) => d.draft.record.draftId),
    controlEpoch: bumpedEpoch,
    updatedAt: staged.now,
  });
  runtime.controlPlane.bumpControlEpoch(actor.tenantId, oppId);
  runtime.recordIdempotency(idemRec);
  return response;
}
