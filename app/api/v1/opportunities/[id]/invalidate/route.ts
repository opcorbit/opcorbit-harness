import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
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
  withCorePersistenceTransaction,
} from '@/http';
import { getArtifactVault } from '@/artifacts';
import { getDeliverableStore } from '@/domain/marketing';
import { getReleaseStore } from '@/domain/releases';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';
import { VersionConflictError } from '@/storage/db';
import type { InvalidateOpportunityResult } from '@/http/runtime-state';

export const dynamic = 'force-dynamic';

const InvalidateBodySchema = z
  .object({
    operationId: z.string().min(6).max(128).optional(),
    triggerReason: z
      .enum(['evidence_revised', 'release_revoked', 'policy_epoch_bumped'])
      .optional(),
  })
  .optional();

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
  const { actor, session } = auth.context;
  const opp = runtime.getAuthorizedOpportunity(actor, id);

  if (!opp) {
    return uniformNotFoundResponse(requestId);
  }

  let rawBody: unknown = undefined;
  const text = await request.text();
  if (text.trim().length > 0) {
    try {
      rawBody = JSON.parse(text);
    } catch {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: 'Invalid JSON request body',
        requestId,
      });
    }
  }

  const parsed = InvalidateBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid invalidation payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data?.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  // P1-7: Mandatory Idempotency-Key on ALL mutation requests
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for opportunity invalidation',
      operationId,
    );
  }

  const triggerReason = parsed.data?.triggerReason ?? 'evidence_revised';
  const scope = `opportunity:${id}:invalidate:post`;
  const paramsHash = computeCanonicalParamsHash({
    opportunityId: id,
    triggerReason,
  });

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
        'x-request-id': requestId,
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  // P1-7: Mandatory If-Match on ALL mutation requests
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${opp.evidenceVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== opp.evidenceVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${opp.evidenceVersion}"`,
      requestId,
      operationId,
    });
  }

  try {
    const deliverableStore = getDeliverableStore();
    const releaseStore = getReleaseStore();
    const vault = getArtifactVault();
    const currentExactOppEpoch =
      runtime.controlPlane.getExactPartitionEpoch?.(
        actor.tenantId,
        opp.opportunityId,
      ) ?? runtime.controlPlane.getControlEpoch(actor.tenantId, opp.opportunityId);
    const nextOppEpoch = currentExactOppEpoch + 1;

    let stagedResult: InvalidateOpportunityResult | null = null;
    let builtResponse: NextResponse | null = null;
    let finalizedIdemRec: {
      tenantId: string;
      actorId: string;
      scope: string;
      idempotencyKey: string;
      operationId: string | null;
      paramsHash: string;
      expectedVersion: number;
      outcomeStatus: 'completed';
      status: number;
      body: Record<string, unknown>;
      etagVersion: number;
      createdAt: string;
    } | null = null;
    let pgReplayBody: Record<string, unknown> | null = null;
    let pgReplayStatus = 200;
    let pgReplayEtag: number | undefined;

    const buildInvalidationResponse = async (res: InvalidateOpportunityResult) => {
      const resp = apiSuccessResponse({
        requestId,
        operationId,
        etagVersion: res.opportunity.evidenceVersion,
        meta: buildDefaultMeta({
          workRev: res.opportunity.evidenceVersion,
          policyEpoch: res.opportunity.policyEpoch,
          controlEpoch: nextOppEpoch,
          allowedActions: ['reapprove_release_03_to_04'],
          blockingReasons: ['dependent_releases_invalidated'],
        }),
        data: {
          authorizedProjection: res.authorizedProjection,
          l0ExecutionSource: res.l0ExecutionSource ?? 'in_memory_deterministic',
        },
      });
      const clonedBody = (await resp.clone().json()) as Record<string, unknown>;
      return {
        resp,
        idemRec: {
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey,
          operationId,
          paramsHash,
          expectedVersion: ifMatch.version,
          outcomeStatus: 'completed' as const,
          status: 200,
          body: clonedBody,
          etagVersion: res.opportunity.evidenceVersion,
          createdAt: new Date().toISOString(),
        },
      };
    };

    // Codex P0-05 + Grok P0-2 + Grok P1-9:
    // Single atomic PG18 transaction (canonical lock order):
    // 1. reserveIdempotencyInFlight
    // 2. L0 SQL invalidation on tx.client (locks opportunities FOR UPDATE -> updates opportunities, releases, artifacts)
    // 3. upsert staged invalidated deliverable_drafts + artifacts (without mutating live memory!)
    // 4. appendControlEpoch
    // 5. finalizeIdempotency
    const persisted = await withCorePersistenceTransaction(runtime, async (tx) => {
      const pgRes = await tx.reserveIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: ifMatch.version,
      });
      if (pgRes.kind === 'replay') {
        pgReplayBody = pgRes.record.body;
        pgReplayStatus = pgRes.record.status;
        pgReplayEtag = pgRes.record.etagVersion;
        return;
      }

      const l0Res = await runtime.invalidateOpportunityWithL0FastPath({
        actor,
        opportunityId: id,
        requestId,
        triggerReason,
        ifMatchEvidenceVersion: ifMatch.version,
        executionMode: session?.executionMode,
        expectedControlEpoch: session?.controlEpoch,
        existingClient: tx.client,
        stageOnly: true,
      });
      if (!l0Res) {
        return;
      }
      stagedResult = l0Res;
      const nowIso = l0Res.opportunity.updatedAt;

      // Keep opportunities synced if L0 ran deterministically; ALWAYS ensure any staged release
      // (including seeded releases not yet flushed to PG18) exists as invalidated BEFORE upserting
      // dependent deliverable_drafts/artifacts to satisfy FK artifacts_release_id_fkey.
      if (l0Res.l0ExecutionSource !== 'pg18_l0_sql_fast_path') {
        await tx.upsertOpportunity(l0Res.opportunity, {
          expectedEvidenceVersion: ifMatch.version,
        });
      }
      for (const rel of releaseStore.releases.values()) {
        if (rel.record.opportunityId === id) {
          const stagedRel = structuredClone(rel);
          if (stagedRel.record.status === 'active') {
            stagedRel.record.status = 'invalidated';
            stagedRel.record.invalidatedAt =
              stagedRel.record.invalidatedAt ?? nowIso;
            stagedRel.revocationReason = triggerReason;
            stagedRel.version += 1;
          }
          await tx.upsertRelease(stagedRel);
        }
      }

      // Stage & persist dependent deliverable drafts & artifacts (live stores untouched until COMMIT!)
      const persistedArtifactIds = new Set<string>();
      for (const draft of deliverableStore.drafts.values()) {
        if (draft.record.opportunityId === id) {
          const stagedDraft = structuredClone(draft);
          stagedDraft.record.status = 'invalidated';
          stagedDraft.record.updatedAt = nowIso;
          let stagedArtEntry = stagedDraft.record.artifactId
            ? vault.getEntrySnapshot(stagedDraft.record.artifactId)
            : null;
          if (stagedArtEntry) {
            stagedArtEntry = structuredClone(stagedArtEntry);
            stagedArtEntry.record.approvalStatus = 'invalidated';
            stagedArtEntry.revokedAt = stagedArtEntry.revokedAt ?? nowIso;
            stagedArtEntry.revocationReason =
              stagedArtEntry.revocationReason ?? triggerReason;
            persistedArtifactIds.add(stagedArtEntry.record.artifactId);
          }
          await tx.upsertDeliverableDraft(stagedDraft, {
            skipParentReleaseUpsert: true,
            stagedArtifactEntry: stagedArtEntry,
          });
        }
      }
      for (const artId of l0Res.backendInvalidation.allInvalidatedArtifactIds) {
        if (persistedArtifactIds.has(artId)) continue;
        const entry = vault.getEntrySnapshot(artId);
        if (entry) {
          const stagedEntry = structuredClone(entry);
          stagedEntry.record.approvalStatus = 'invalidated';
          stagedEntry.revokedAt = stagedEntry.revokedAt ?? nowIso;
          stagedEntry.revocationReason =
            stagedEntry.revocationReason ?? triggerReason;
          await tx.upsertArtifact(stagedEntry, {
            skipParentReleaseUpsert: true,
          });
        }
      }

      await tx.appendControlEpoch({
        tenantId: actor.tenantId,
        opportunityId: opp.opportunityId,
        epochValue: nextOppEpoch,
        actorId: actor.actorId,
        reason: triggerReason,
      });

      const built = await buildInvalidationResponse(l0Res);
      builtResponse = built.resp;
      finalizedIdemRec = built.idemRec;
      await tx.finalizeIdempotency(built.idemRec);
    });

    if (pgReplayBody !== null) {
      return NextResponse.json(pgReplayBody, {
        status: pgReplayStatus,
        headers: {
          'Cache-Control': 'no-store',
          'X-Idempotency-Replayed': 'true',
          'x-request-id': requestId,
          ...(pgReplayEtag !== undefined ? { ETag: `"v${pgReplayEtag}"` } : {}),
        },
      });
    }

    if (!persisted) {
      // Pure in-memory unit-test path (no PG configured)
      stagedResult = await runtime.invalidateOpportunityWithL0FastPath({
        actor,
        opportunityId: id,
        requestId,
        triggerReason,
        ifMatchEvidenceVersion: ifMatch.version,
        executionMode: session?.executionMode,
        expectedControlEpoch: session?.controlEpoch,
        stageOnly: true,
      });
      if (!stagedResult) {
        return uniformNotFoundResponse(requestId);
      }
      const built = await buildInvalidationResponse(stagedResult);
      builtResponse = built.resp;
      finalizedIdemRec = built.idemRec;
    }

    if (!stagedResult || !builtResponse || !finalizedIdemRec) {
      return uniformNotFoundResponse(requestId);
    }

    // Commit-Before-Publish: publish into live stores & controlPlane ONLY AFTER PG18 COMMIT succeeded!
    runtime.publishInvalidatedOpportunity({
      opportunityId: id,
      backend: stagedResult.backendInvalidation,
      authorizedProjection: stagedResult.authorizedProjection,
      l0ExecutionSource:
        stagedResult.l0ExecutionSource ?? 'in_memory_deterministic',
      l0Metrics: stagedResult.l0Metrics ?? null,
    });
    const nowIso = stagedResult.opportunity.updatedAt;
    const relOpp = releaseStore.opportunities.get(id);
    if (relOpp) {
      relOpp.evidenceVersion = stagedResult.opportunity.evidenceVersion;
      relOpp.policyEpoch = stagedResult.opportunity.policyEpoch;
      relOpp.buyerVerified = stagedResult.opportunity.buyerVerified;
      relOpp.updatedAt = nowIso;
      relOpp.controlEpoch = nextOppEpoch;
      for (const rel of releaseStore.releases.values()) {
        if (
          rel.record.tenantId === relOpp.tenantId &&
          rel.record.opportunityId === id &&
          rel.record.status === 'active'
        ) {
          rel.record.status = 'invalidated';
          rel.record.invalidatedAt = rel.record.invalidatedAt ?? nowIso;
          rel.revocationReason = triggerReason;
          rel.version += 1;
        }
      }
      deliverableStore.invalidateByOpportunity(id, triggerReason, nowIso);
      vault.invalidateByOpportunity(id, triggerReason, nowIso);
    }

    runtime.recordIdempotency(finalizedIdemRec);
    return builtResponse;
  } catch (err) {
    const mappedCore = mapCorePersistenceErrorToResponse(
      err,
      requestId,
      operationId,
    );
    if (mappedCore) return mappedCore;
    const errObj =
      err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
    const errName = typeof errObj?.name === 'string' ? errObj.name : '';
    const errCode = typeof errObj?.code === 'string' ? errObj.code : '';
    const errMessage =
      typeof errObj?.message === 'string'
        ? errObj.message
        : err instanceof Error
          ? err.message
          : 'Opportunity invalidation failed';

    if (
      err instanceof ControlRevocationError ||
      errName === 'ControlRevocationError' ||
      errCode === 'CONTROL_EPOCH_REVOKED'
    ) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: errMessage,
        requestId,
        operationId,
      });
    }
    if (
      err instanceof VersionConflictError ||
      errName === 'VersionConflictError' ||
      errCode === 'PRECONDITION_VERSION_MISMATCH'
    ) {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: errMessage,
        requestId,
        operationId,
      });
    }
    // P1-2: Duck-typed PgL0FastPathUnavailableError -> structured HTTP 503 JSON (zero 500 empty body)
    if (
      errCode === 'PG_L0_FAST_PATH_UNAVAILABLE' ||
      errName === 'PgL0FastPathUnavailableError' ||
      errMessage.includes('PG_L0_FAST_PATH_UNAVAILABLE')
    ) {
      return NextResponse.json(
        {
          ok: false,
          status: 503,
          code: 'PG_L0_FAST_PATH_UNAVAILABLE',
          message: errMessage,
          requestId,
          operationId,
        },
        {
          status: 503,
          headers: {
            'x-request-id': requestId,
            'cache-control': 'no-store',
          },
        },
      );
    }
    throw err;
  }
}
