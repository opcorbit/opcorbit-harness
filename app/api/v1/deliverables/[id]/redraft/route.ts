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
  type StoredIdempotencyRecord,
} from '@/http';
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

type FirstReceipt = Readonly<{
  status: 201;
  headers: Headers;
  serializedBody: string;
  body: StoredIdempotencyRecord['body'];
}>;

type ReplayReceipt = Pick<StoredIdempotencyRecord, 'status' | 'body'>;

async function prepareFirstReceipt(
  params: Omit<Parameters<typeof apiSuccessResponse>[0], 'status' | 'etagVersion'> & {
    etagVersion: number;
  },
): Promise<FirstReceipt> {
  const status = 201;
  const formatted = apiSuccessResponse({ ...params, status });
  // Keep the wire bytes and their persisted JSON together, outside any response stream.
  const serializedBody = await formatted.text();
  return {
    status,
    headers: new Headers(formatted.headers),
    serializedBody,
    body: JSON.parse(serializedBody) as StoredIdempotencyRecord['body'],
  };
}

function replayReceipt(record: ReplayReceipt): NextResponse {
  return NextResponse.json(record.body, {
    status: record.status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Idempotency-Replayed': 'true',
    },
  });
}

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

  const reserved = runtime.reserveIdempotencyInFlight({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
  });

  if (reserved.kind === 'conflict' || reserved.kind === 'version_mismatch') {
    return apiErrorResponse({
      status: reserved.kind === 'version_mismatch' ? 412 : 409,
      code:
        reserved.kind === 'version_mismatch'
          ? 'PRECONDITION_VERSION_MISMATCH'
          : 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: reserved.reason,
      requestId,
      operationId,
    });
  }

  if (reserved.kind === 'replay') {
    return replayReceipt(reserved.record);
  }

  const releaseInFlight = () => {
    runtime.releaseIdempotencyInFlight({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
    });
  };

  const ifMatchHeader = request.headers.get('if-match');
  let ifMatchVersion = body.ifMatchVersion;
  if (ifMatchHeader !== null) {
    const parsedIfMatch = parseIfMatchVersion(ifMatchHeader);
    if (parsedIfMatch.state !== 'valid') {
      releaseInFlight();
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
    releaseInFlight();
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
    now: _ignoredClientNow,
    ...restExtras
  } = body;

  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    lookup.value.record.opportunityId,
  );

  // Commit-Before-Publish: Stage redraft WITHOUT mutating live maps or vault!
  const result = store.redraftDeliverableVersion({
    ...restExtras,
    actor,
    previousDraftId: id,
    ifMatchVersion,
    revisionIntent: revisionIntent as AuthorizedRevisionIntent,
    revisionNote,
    requiresNewBusinessFacts,
    now: undefined,
    controlEpoch: currentControlEpoch,
    stageOnly: true,
  });

  if (!result.ok) {
    releaseInFlight();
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

  const receipt = await prepareFirstReceipt({
    requestId,
    operationId,
    etagVersion: result.draft.record.version,
    meta: buildDefaultMeta({
      workRev: result.draft.record.evidenceVersion,
      policyEpoch: result.draft.record.policyEpoch,
      controlEpoch: currentControlEpoch,
      allowedActions: ['approve_internal_only', 'return_for_revision'],
      blockingReasons: ['pending_independent_human_review'],
    }),
    data: {
      deliverable: result.draft,
      diff: result.diff,
    },
  });

  const idemRec: StoredIdempotencyRecord = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: ifMatchVersion,
    outcomeStatus: 'completed',
    status: receipt.status,
    body: receipt.body,
    etagVersion: result.draft.record.version,
    createdAt: new Date().toISOString(),
  };

  const persistence: { replay: ReplayReceipt | null } = { replay: null };
  try {
    await withCorePersistenceTransaction(runtime, async (tx) => {
      const pgRes = await tx.reserveIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: ifMatchVersion,
      });
      if (pgRes.kind === 'replay') {
        persistence.replay = {
          status: pgRes.record.status,
          body: pgRes.record.body,
        };
        return;
      }
      await tx.lockReleaseForUpdate(result.draft.record.releaseId);
      await tx.assertDeliverableDraftMutableForRedraft(id, ifMatchVersion);
      await tx.upsertDeliverableDraft(result.draft, {
        stagedArtifactEntry: result.stagedArtifactEntry,
      });
      if (result.stagedSupersededArtifactEntry) {
        await tx.upsertArtifact(result.stagedSupersededArtifactEntry);
      }
      await tx.finalizeIdempotency(idemRec);
    });
  } catch (err) {
    releaseInFlight();
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  if (persistence.replay) {
    releaseInFlight();
    return replayReceipt(persistence.replay);
  }

  store.publishRedraftedDraft(
    result.draft,
    result.stagedArtifactEntry,
    result.stagedSupersededArtifactEntry,
  );
  runtime.recordIdempotency(idemRec);
  return new NextResponse(receipt.serializedBody, {
    status: receipt.status,
    headers: receipt.headers,
  });
}
