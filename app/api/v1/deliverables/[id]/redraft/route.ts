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
  parseIfMatchVersion,
  persistArtifactToPg,
  persistDeliverableDraftToPg,
  persistIdempotencyToPg,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
} from '@/http';
import { getArtifactVault } from '@/artifacts';
import {
  getDeliverableStore,
  type AuthorizedRevisionIntent,
} from '@/domain/marketing';

export const dynamic = 'force-dynamic';

const RedraftBodySchema = z
  .object({
    operationId: z.string().min(6).max(128).optional(),
    revisionIntent: z.enum([
      'clarify_scope_boundary',
      'refine_internal_watermark',
      'format_checklist_clarity',
      'tighten_wording_within_release',
    ]),
    revisionNote: z.string().max(500).optional(),
    requiresNewBusinessFacts: z.boolean().optional(),
    ifMatchVersion: z.number().int().positive().optional(),
  })
  .passthrough();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  await ensureCoreStateHydratedFromPg(runtime);
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const store = getDeliverableStore();
  const { id } = await context.params;
  const { actor } = auth.context;

  const lookup = store.lookupDraftConstantWork(actor, id, requestId);
  if (!lookup.foundAndAuthorized) {
    return new NextResponse(lookup.serializedBody, {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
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

  const parsed = RedraftBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid redraft payload',
      requestId,
    });
  }

  const body = parsed.data;
  const operationId = extractOperationId(request, body.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `deliverables:${id}:redraft`;
  const paramsHash = computeCanonicalParamsHash({
    previousDraftId: id,
    revisionIntent: body.revisionIntent,
    revisionNote: body.revisionNote ?? '',
    requiresNewBusinessFacts: Boolean(body.requiresNewBusinessFacts),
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
      },
    });
  }

  const ifMatchHeader = request.headers.get('if-match');
  let ifMatchVersion = body.ifMatchVersion;
  if (ifMatchHeader !== null) {
    const parsedIfMatch = parseIfMatchVersion(ifMatchHeader);
    if (parsedIfMatch.state !== 'valid') {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: 'Invalid If-Match header format',
        requestId,
        operationId,
      });
    }
    ifMatchVersion = parsedIfMatch.version;
  }

  if (ifMatchVersion === undefined) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: 'If-Match header or ifMatchVersion is required to redraft deliverable',
      requestId,
      operationId,
    });
  }

  const {
    operationId: _opId,
    ifMatchVersion: _imv,
    revisionIntent,
    revisionNote,
    requiresNewBusinessFacts,
    ...restExtras
  } = body;

  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    lookup.value.record.opportunityId,
  );

  const result = store.redraftDeliverableVersion({
    ...restExtras,
    actor,
    previousDraftId: id,
    ifMatchVersion,
    revisionIntent: revisionIntent as AuthorizedRevisionIntent,
    revisionNote,
    requiresNewBusinessFacts,
    controlEpoch: currentControlEpoch,
  });

  if (!result.ok) {
    if (result.status === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const codeMap = {
      403: 'FORBIDDEN_ACTION',
      409: 'CONFLICT_PARAMS_OR_INVALIDATED',
      412: 'PRECONDITION_VERSION_MISMATCH',
      422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    } as const;
    return apiErrorResponse({
      status: result.status,
      code: codeMap[result.status],
      message: `${result.code}: ${result.message}`,
      requestId,
      operationId,
    });
  }

  // Persist new draft + superseded prior artifact + new artifact to PG18
  const prevArtifactId = lookup.value.record.artifactId;
  if (prevArtifactId) {
    const prevEntry = getArtifactVault().getEntrySnapshot(prevArtifactId);
    if (prevEntry) {
      await persistArtifactToPg(runtime, prevEntry);
    }
  }
  await persistDeliverableDraftToPg(runtime, result.draft);

  const response = apiSuccessResponse({
    status: 201,
    requestId,
    operationId,
    etagVersion: result.draft.record.version,
    meta: buildDefaultMeta({
      workRev: result.draft.record.evidenceVersion,
      policyEpoch: result.draft.record.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(
        actor.tenantId,
        result.draft.record.opportunityId,
      ),
      allowedActions: ['approve_internal_only', 'return_for_revision'],
      blockingReasons: ['pending_independent_human_review'],
    }),
    data: {
      deliverable: result.draft,
      diff: result.diff,
    },
  });

  if (idempotencyKey) {
    const clonedBody = (await response.clone().json()) as Record<string, unknown>;
    const idemRec = {
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      expectedVersion: ifMatchVersion,
      outcomeStatus: 'completed' as const,
      status: 201,
      body: clonedBody,
      etagVersion: result.draft.record.version,
      createdAt: new Date().toISOString(),
    };
    runtime.recordIdempotency(idemRec);
    await persistIdempotencyToPg(runtime, idemRec);
  }

  return response;
}
