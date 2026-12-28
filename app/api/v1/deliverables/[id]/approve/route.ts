import { NextResponse } from 'next/server';
import { z } from 'zod';
import { Sha256HexSchema } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  CorePersistenceUnavailableError,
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
  persistApprovalReceiptToPg,
  persistDeliverableDraftToPg,
  persistIdempotencyToPg,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
} from '@/http';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

const ConfirmationStepSchema = z.object({
  confirmationId: z.string().min(3).max(128),
  actorId: z.string().min(3).max(64),
  stage: z.union([z.literal(1), z.literal(2)]),
  actionSummary: z.string().min(1).max(300),
  confirmedAt: z.iso.datetime(),
});

const ApproveBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64),
  expectedRenderedSha256: Sha256HexSchema,
  ifMatchVersion: z.number().int().positive().optional(),
  expectedPolicyEpoch: z.number().int().positive().optional(),
  policyEpoch: z.number().int().positive().optional(),
  expectedControlEpoch: z.number().int().positive().optional(),
  controlEpoch: z.number().int().positive().optional(),
  smeSinglePersonModeEnabled: z.boolean().optional(),
  requestSinglePersonSelfReview: z.boolean().optional(),
  singlePersonModeOptInAt: z.iso.datetime().nullable().optional(),
  stage1Confirmation: ConfirmationStepSchema,
  stage2Confirmation: ConfirmationStepSchema,
  externalSend: z.boolean().optional(),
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

  const parsed = ApproveBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid approval payload',
      requestId,
    });
  }

  const body = parsed.data;
  const operationId = extractOperationId(request, body.operationId);

  if (body.externalSend) {
    return NextResponse.json(
      {
        ok: false,
        status: 403,
        code: 'EXTERNAL_SEND_FORBIDDEN',
        message: '禁止外发（仅内部签收）：核准后仅限内部归档，不可外发客户',
        requestId,
        operationId,
        clearClientCache: false,
      },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `deliverables:${id}:approve`;
  const paramsHash = computeCanonicalParamsHash({
    draftId: id,
    projectId: body.projectId,
    expectedRenderedSha256: body.expectedRenderedSha256,
    requestSinglePersonSelfReview: body.requestSinglePersonSelfReview ?? false,
    stage1ConfirmationId: body.stage1Confirmation.confirmationId,
    stage2ConfirmationId: body.stage2Confirmation.confirmationId,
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
      message: 'If-Match header or ifMatchVersion is required to approve deliverable version',
      requestId,
      operationId,
    });
  }

  // C01 fail-closed revocation check BEFORE committing approval
  const targetDraft = lookup.value;
  const effectiveExpectedPolicyEpoch = body.expectedPolicyEpoch ?? body.policyEpoch;
  const effectiveExpectedControlEpoch =
    body.expectedControlEpoch ?? body.controlEpoch;
  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    targetDraft.record.opportunityId,
  );
  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      effectiveExpectedControlEpoch,
    );
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      targetDraft.record.opportunityId,
      effectiveExpectedControlEpoch,
    );
  } catch (err) {
    if (err instanceof ControlRevocationError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: err.message,
        requestId,
        operationId,
        clearClientCache: true,
      });
    }
    throw err;
  }

  const result = store.acceptDeliverableVersion({
    actor,
    draftId: id,
    projectId: body.projectId,
    ifMatchVersion,
    expectedRenderedSha256: body.expectedRenderedSha256,
    expectedPolicyEpoch: effectiveExpectedPolicyEpoch,
    expectedControlEpoch: effectiveExpectedControlEpoch,
    currentControlEpoch,
    operationId,
    idempotencyKey,
    smeSinglePersonModeEnabled: body.smeSinglePersonModeEnabled,
    requestSinglePersonSelfReview: body.requestSinglePersonSelfReview,
    singlePersonModeOptInAt: body.singlePersonModeOptInAt,
    stage1Confirmation: body.stage1Confirmation,
    stage2Confirmation: body.stage2Confirmation,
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

  // Persist approved deliverable + linked artifact status + immutable approval receipt to PG18!
  try {
    await persistDeliverableDraftToPg(runtime, result.draft);
    await persistApprovalReceiptToPg(runtime, result.approvalReceipt);
  } catch (err) {
    if (err instanceof CorePersistenceUnavailableError) {
      return apiErrorResponse({
        status: 503,
        code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
        message: err.message,
        requestId,
        operationId,
      });
    }
    throw err;
  }

  const response = apiSuccessResponse({
    requestId,
    operationId,
    etagVersion: result.draft.record.version,
    meta: buildDefaultMeta({
      workRev: result.draft.record.evidenceVersion,
      policyEpoch: result.draft.record.policyEpoch,
      controlEpoch: currentControlEpoch,
      allowedActions: ['download_artifact', 'verify_reopen'],
      blockingReasons: ['external_distribution_forbidden'],
    }),
    data: {
      deliverable: result.draft,
      approvalSigned: true,
      approvalReceipt: result.approvalReceipt,
      serverReceipt: {
        ...result.approvalReceipt,
        receiptId: result.approvalReceipt.receiptId,
      },
      externalMessagesSent: 0,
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
      createdAt: result.approvalReceipt.recordedAt,
    };
    runtime.recordIdempotency(idemRec);
    await persistIdempotencyToPg(runtime, idemRec);
  }

  return response;
}
