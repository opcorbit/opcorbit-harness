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
  persistDeliverableDraftToPg,
  persistIdempotencyToPg,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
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
      message: 'If-Match header or ifMatchVersion is required to return a deliverable for revision',
      requestId,
      operationId,
    });
  }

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

  await persistDeliverableDraftToPg(runtime, result.draft);

  const response = apiSuccessResponse({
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
      status: 200,
      body: clonedBody,
      etagVersion: result.draft.record.version,
      createdAt: new Date().toISOString(),
    };
    runtime.recordIdempotency(idemRec);
    await persistIdempotencyToPg(runtime, idemRec);
  }

  return response;
}
