import { NextResponse } from 'next/server';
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
  persistDeliverableDraftToPg,
  persistIdempotencyToPg,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
} from '@/http';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  await ensureCoreStateHydratedFromPg(runtime);
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const store = getDeliverableStore();
  const { actor } = auth.context;
  const drafts = store.listAuthorizedDrafts(actor);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['generate_brand_onepager_04', 'review_deliverable'],
    }),
    data: {
      deliverables: drafts,
      authorizedVisibleCount: drafts.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  await ensureCoreStateHydratedFromPg(runtime);
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const store = getDeliverableStore();
  const { actor } = auth.context;

  let rawBody: Record<string, unknown>;
  try {
    const parsedJson = (await request.json()) as unknown;
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      throw new Error('Body must be an object');
    }
    rawBody = parsedJson as Record<string, unknown>;
  } catch {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid JSON request body',
      requestId,
    });
  }

  // External-send prohibition guard even on creation payload
  if (rawBody['externalSend'] === true || rawBody['shareExternally'] === true) {
    return NextResponse.json(
      {
        ok: false,
        status: 403,
        code: 'EXTERNAL_SEND_FORBIDDEN',
        message: '禁止外发（仅内部签收）：品牌单页不允许对外发送或自动分享',
        requestId,
        operationId: extractOperationId(request, rawBody['operationId']),
        clearClientCache: false,
      },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const operationId = extractOperationId(request, rawBody['operationId']);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `deliverables:post:${String(rawBody['releaseId'] ?? 'unknown')}`;
  const paramsHash = computeCanonicalParamsHash(rawBody);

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

  const { operationId: _opId, ...renderFields } = rawBody;
  const oppIdForEpoch =
    typeof renderFields['opportunityId'] === 'string'
      ? renderFields['opportunityId']
      : null;
  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    oppIdForEpoch,
  );
  const result = store.generateBrandOnePager04({
    ...(renderFields as Parameters<typeof store.generateBrandOnePager04>[0]),
    tenantId: (renderFields['tenantId'] as string | undefined) ?? actor.tenantId,
    requestedByActorId:
      (renderFields['requestedByActorId'] as string | undefined) ?? actor.actorId,
    requestedAt:
      (renderFields['requestedAt'] as string | undefined) ??
      new Date().toISOString(),
    controlEpoch: currentControlEpoch,
    actor,
  });

  if (!result.ok) {
    if (result.status === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const codeMap = {
      403: 'FORBIDDEN_ACTION',
      409: 'CONFLICT_PARAMS_OR_INVALIDATED',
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
      allowedActions: ['return_for_revision', 'approve_internal_only'],
      blockingReasons: ['pending_independent_human_review'],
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
