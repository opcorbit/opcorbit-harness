import { NextResponse } from 'next/server';
import { z } from 'zod';
import { Sha256HexSchema } from '@contracts/identity';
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
  idempotencyKeyRequiredResponse,
  mapCorePersistenceErrorToResponse,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
  type StoredIdempotencyRecord,
} from '@/http';
import { getDeliverableStore } from '@/domain/marketing';
import { getReleaseStore } from '@/domain/releases';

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
  expectedControlEpoch: z.number().int().positive(),
  smeSinglePersonModeEnabled: z.boolean().optional(),
  requestSinglePersonSelfReview: z.boolean().optional(),
  singlePersonModeOptInAt: z.iso.datetime().nullable().optional(),
  stage1Confirmation: ConfirmationStepSchema,
  stage2Confirmation: ConfirmationStepSchema,
  externalSend: z.boolean().optional(),
});

type ApprovalResponseSnapshot = {
  serializedBody: string;
  status: number;
  statusText: string;
  headers: Headers;
};

type ApprovalReplay = Pick<StoredIdempotencyRecord, 'status' | 'body'>;

async function snapshotApprovalResponse(
  response: NextResponse,
): Promise<ApprovalResponseSnapshot> {
  return {
    serializedBody: await response.text(),
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  };
}

function replayApproval(record: ApprovalReplay): NextResponse {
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
): Promise<NextResponse> {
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
      message:
        'If-Match header or ifMatchVersion is required to approve deliverable version',
      requestId,
      operationId,
    });
  }

  // Attempt 3 P0-A1: Strictly require explicit `expectedControlEpoch` (zero legacy `controlEpoch` alias bypass!)
  // AND enforce live C01 / draft-invalidation / release-revocation checks BEFORE ANY in-memory OR PG replay!
  const effectiveExpectedControlEpoch = body.expectedControlEpoch;
  const targetDraft = lookup.value;
  const effectiveExpectedPolicyEpoch =
    body.expectedPolicyEpoch ?? body.policyEpoch;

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

  const parentRelease = getReleaseStore().releases.get(
    targetDraft.record.releaseId,
  );
  if (
    targetDraft.record.status === 'invalidated' ||
    parentRelease?.record.status === 'invalidated' ||
    parentRelease?.record.status === 'revoked'
  ) {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message:
        '交付件或上游放行凭证已失效/撤回，严禁核准或重放旧审批回执（approvalSigned=true）',
      requestId,
      operationId,
      clearClientCache: true,
    });
  }

  const scope = `deliverables:${id}:approve`;
  const paramsHash = computeCanonicalParamsHash({
    draftId: id,
    projectId: body.projectId,
    expectedRenderedSha256: body.expectedRenderedSha256,
    expectedControlEpoch: effectiveExpectedControlEpoch,
    requestSinglePersonSelfReview: body.requestSinglePersonSelfReview ?? false,
    stage1ConfirmationId: body.stage1Confirmation.confirmationId,
    stage2ConfirmationId: body.stage2Confirmation.confirmationId,
  });

  // P0-B: Atomically reserve idempotency in-flight BEFORE any business mutation
  const reserved = runtime.reserveIdempotencyInFlight({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: ifMatchVersion,
  });

  if (reserved.kind === 'version_mismatch') {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: reserved.reason,
      requestId,
      operationId,
    });
  }

  if (reserved.kind === 'conflict') {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: reserved.reason,
      requestId,
      operationId,
    });
  }

  if (reserved.kind === 'replay') {
    return replayApproval(reserved.record);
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

  // Codex P0-02 + Grok P1-1: Commit-Before-Publish! Stage approval WITHOUT mutating live maps!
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

  const serverReceipt = {
    ...result.approvalReceipt,
    receiptId: result.approvalReceipt.receiptId,
  };

  // Keep a wire snapshot across the transaction so the caller gets a fresh body.
  const { serializedBody, ...responseInit } = await snapshotApprovalResponse(
    apiSuccessResponse({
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
        serverReceipt,
        externalMessagesSent: 0,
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
    status: responseInit.status,
    body: JSON.parse(serializedBody) as StoredIdempotencyRecord['body'],
    etagVersion: result.draft.record.version,
    createdAt: result.approvalReceipt.recordedAt,
  };

  // Codex P0-01 + P0-02 + Grok P1-9: Single atomic PG18 TX in canonical lock order:
  // 1. command_idempotency (reserve in_flight) -> 2. releases (FOR UPDATE) ->
  // 3. deliverable_drafts (FOR UPDATE) -> 4. artifacts -> 5. approval_receipts -> 6. finalize idempotency
  // Live memory is published STRICTLY AFTER COMMIT succeeds!
  const pgResult: { replay?: ApprovalReplay } = {};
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
        await tx.assertApprovalReplayStillValid({
          tenantId: actor.tenantId,
          opportunityId: targetDraft.record.opportunityId,
          expectedControlEpoch: effectiveExpectedControlEpoch,
          draftId: id,
          releaseId: targetDraft.record.releaseId,
        });
        pgResult.replay = {
          status: pgRes.record.status,
          body: pgRes.record.body,
        };
        return;
      }
      await tx.lockReleaseForUpdate(result.draft.record.releaseId);
      await tx.assertDeliverableDraftMutableForApproval(id, ifMatchVersion);
      await tx.upsertDeliverableDraft(result.draft, {
        enforceMonotonicUpdate: true,
        stagedArtifactEntry: result.stagedArtifactEntry,
      });
      await tx.insertApprovalReceipt(result.approvalReceipt, {
        skipParentReleaseUpsert: true,
      });
      await tx.finalizeIdempotency(idemRec);
    });
  } catch (err) {
    releaseInFlight();
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  if (pgResult.replay) {
    releaseInFlight();
    return replayApproval(pgResult.replay);
  }

  // Publish committed state into live memory ONLY AFTER PG18 COMMIT!
  store.publishApprovedDraft(
    result.draft,
    result.approvalReceipt,
    result.stagedArtifactEntry,
  );
  runtime.recordIdempotency(idemRec);
  return new NextResponse(serializedBody, responseInit);
}
