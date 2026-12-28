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
    const result = await runtime.invalidateOpportunityWithL0FastPath({
      actor,
      opportunityId: id,
      requestId,
      triggerReason,
      ifMatchEvidenceVersion: ifMatch.version,
      executionMode: session?.executionMode,
      expectedControlEpoch: session?.controlEpoch,
    });

    if (!result) {
      return uniformNotFoundResponse(requestId);
    }

    // Synchronize updated opportunity & cascade invalidation to ReleaseStore / DeliverableStore / Vault and persist to PG18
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

    const controlEpoch = runtime.controlPlane.getControlEpoch(
      actor.tenantId,
      opp.opportunityId,
    );
    if (relOpp) {
      relOpp.controlEpoch = controlEpoch;
    }

    // G05 Dual-Answer Frontend Response: strictly returns ONLY FrontendAuthorizedProjection
    const response = apiSuccessResponse({
      requestId,
      operationId,
      etagVersion: result.opportunity.evidenceVersion,
      meta: buildDefaultMeta({
        workRev: result.opportunity.evidenceVersion,
        policyEpoch: result.opportunity.policyEpoch,
        controlEpoch,
        allowedActions: ['reapprove_release_03_to_04'],
        blockingReasons: ['dependent_releases_invalidated'],
      }),
      data: {
        authorizedProjection: result.authorizedProjection,
        l0ExecutionSource: result.l0ExecutionSource ?? 'in_memory_deterministic',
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
      status: 200,
      body: clonedBody,
      etagVersion: result.opportunity.evidenceVersion,
      createdAt: new Date().toISOString(),
    };

    // P0-B + P0-E: Persist bumped control_epochs + opportunity + releases/drafts/artifacts + idempotency in ONE transaction!
    await withCorePersistenceTransaction(runtime, async (tx) => {
      await tx.appendControlEpoch({
        tenantId: actor.tenantId,
        opportunityId: opp.opportunityId,
        epochValue: controlEpoch,
        actorId: actor.actorId,
        reason: triggerReason,
      });
      await tx.upsertOpportunity(result.opportunity);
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

    runtime.recordIdempotency(idemRec);
    return response;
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
