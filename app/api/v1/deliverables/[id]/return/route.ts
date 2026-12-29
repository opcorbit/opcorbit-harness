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
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

const ReturnBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  releaseId: z.string().min(6).max(128),
  returnReason: z.string().min(4).max(1000),
  requiredChanges: z.array(z.string().min(2).max(300)).min(1),
  ifMatchVersion: z.number().int().positive().optional(),
});

type StoredReturnReceipt = Pick<StoredIdempotencyRecord, 'body' | 'status'>;

type ReturnReceipt = {
  serializedBody: string;
  body: StoredReturnReceipt['body'];
  init: { status: number; statusText: string; headers: Headers };
};

async function readReturnReceipt(response: NextResponse): Promise<ReturnReceipt> {
  const serializedBody = await response.text();
  return {
    serializedBody,
    body: JSON.parse(serializedBody) as ReturnReceipt['body'],
    init: {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    },
  };
}

function replayReturnReceipt({ body, status }: StoredReturnReceipt): NextResponse {
  return NextResponse.json(body, {
    status,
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

  const parsed = ReturnBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid return payload',
      requestId,
    });
  }

  const body = parsed.data;
  const operationId = extractOperationId(request, body.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `deliverables:${id}:return`;
  const paramsHash = computeCanonicalParamsHash({
    draftId: id,
    releaseId: body.releaseId,
    returnReason: body.returnReason,
    requiredChanges: body.requiredChanges,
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
    return replayReturnReceipt(reserved.record);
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
      message: 'If-Match header or ifMatchVersion is required to return a deliverable for revision',
      requestId,
      operationId,
    });
  }

  // Codex P0-02 + P0-03 + Grok P0-1: Commit-Before-Publish! Stage return WITHOUT mutating live maps!
  const result = store.returnForRevision({
    actor,
    payload: {
      draftId: id,
      releaseId: body.releaseId,
      reviewerActorId: actor.actorId,
      returnReason: body.returnReason,
      requiredChanges: body.requiredChanges,
      invalidatesPriorApproval: true,
      requiresFreshResign: true,
      ifMatchVersion,
      returnedAt: new Date().toISOString(),
    },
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

  const receipt = await readReturnReceipt(
    apiSuccessResponse({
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
        allowedActions: ['redraft_deliverable_version'],
        blockingReasons: ['returned_for_revision_download_blocked'],
      }),
      data: {
        deliverable: result.draft,
      },
    }),
  );

  const idemRec: StoredIdempotencyRecord = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: ifMatchVersion,
    outcomeStatus: 'completed',
    status: receipt.init.status,
    body: receipt.body,
    etagVersion: result.draft.record.version,
    createdAt: new Date().toISOString(),
  };

  const transactionResult: { replay?: StoredReturnReceipt } = {};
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
        transactionResult.replay = pgRes.record;
        return;
      }
      // Canonical lock order: releases (FOR UPDATE) -> deliverable_drafts (FOR UPDATE) -> artifacts
      await tx.lockReleaseForUpdate(result.draft.record.releaseId);
      await tx.assertDeliverableDraftMutableForReturn(id, ifMatchVersion);
      await tx.upsertDeliverableDraft(result.draft, {
        enforceMonotonicUpdate: true,
        stagedArtifactEntry: result.stagedArtifactEntry,
      });
      await tx.finalizeIdempotency(idemRec);
    });
  } catch (err) {
    releaseInFlight();
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  if (transactionResult.replay) {
    releaseInFlight();
    return replayReturnReceipt(transactionResult.replay);
  }

  store.publishReturnedDraft(result.draft, result.stagedArtifactEntry);
  runtime.recordIdempotency(idemRec);
  return new NextResponse(receipt.serializedBody, receipt.init);
}
