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
  mapCorePersistenceErrorToResponse,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
  withCorePersistenceTransaction,
  type StoredIdempotencyRecord,
} from '@/http';
import { getDeliverableStore } from '@/domain/marketing';
import { getReleaseStore } from '@/domain/releases';
import type { RuntimeInboxItem } from '@/http/runtime-state';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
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
  const { actor } = auth.context;
  const drafts = store.listAuthorizedDrafts(actor);
  const authorizedInbox = runtime.listAuthorizedInbox(actor);
  const inboxByDraftId = new Map(
    authorizedInbox
      .filter((i) => i.sourceResourceType === 'deliverable_draft')
      .map((i) => [i.sourceResourceId, i]),
  );

  // Codex P1-06: Attach each draft's exact opportunity partition controlEpoch & real server inbox mapping
  const enrichedDrafts = drafts.map((d) => {
    const oppCtrlEpoch = runtime.controlPlane.getControlEpoch(
      actor.tenantId,
      d.record.opportunityId,
    );
    const linkedInbox = inboxByDraftId.get(d.record.draftId);
    return {
      ...d,
      controlEpoch: oppCtrlEpoch,
      inboxId: linkedInbox?.inboxId ?? null,
      inboxSourceVersion: linkedInbox?.sourceVersion ?? null,
    };
  });

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['generate_brand_onepager_04', 'review_deliverable'],
    }),
    data: {
      deliverables: enrichedDrafts,
      authorizedVisibleCount: enrichedDrafts.length,
    },
  });
}

type DraftCreationReceipt = Readonly<{
  body: StoredIdempotencyRecord['body'];
  serializedBody: string;
  init: Readonly<{ status: 201; statusText: string; headers: Headers }>;
}>;

async function prepareDraftCreationReceipt(
  params: Parameters<typeof apiSuccessResponse>[0] & {
    status: 201;
    etagVersion: number;
  },
): Promise<DraftCreationReceipt> {
  const response = apiSuccessResponse(params);
  // Keep the validated wire payload and its metadata across the transaction.
  const serializedBody = await response.text();
  return {
    body: JSON.parse(serializedBody) as DraftCreationReceipt['body'],
    serializedBody,
    init: {
      status: params.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    },
  };
}

export async function POST(request: Request) {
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
    return NextResponse.json(reserved.record.body, {
      status: reserved.record.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
      },
    });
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
    stageOnly: true,
    actor,
  });

  if (!result.ok) {
    releaseInFlight();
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

  // Codex P1-06: Create REAL server-persisted inbox_items rows for authorized reviewer(s)/approver(s)
  // so Mobile discovery never fabricates fake `inb_${draftId}` IDs and `/read` succeeds with 200!
  const linkedRelease = getReleaseStore().releases.get(
    result.draft.record.releaseId,
  );
  const recipientActorIds = new Set<string>([actor.actorId]);
  if (linkedRelease?.record.smeSeparationOfDuties.reviewerActorId) {
    recipientActorIds.add(
      linkedRelease.record.smeSeparationOfDuties.reviewerActorId,
    );
  }
  if (linkedRelease?.record.approverId) {
    recipientActorIds.add(linkedRelease.record.approverId);
  }
  const nowIso = result.draft.record.createdAt;
  const createdInboxItems: RuntimeInboxItem[] = Array.from(recipientActorIds)
    .filter((aid) => {
      const targetActor = runtime.getActor(aid);
      return Boolean(
        targetActor &&
          targetActor.tenantId === result.draft.record.tenantId &&
          targetActor.allowedProjectIds.includes(result.draft.record.projectId),
      );
    })
    .map((recipientActorId) => ({
      inboxId: `inb_drf_${result.draft.record.draftId}_${recipientActorId}`,
      tenantId: result.draft.record.tenantId,
      projectId: result.draft.record.projectId,
      recipientActorId,
      sourceResourceType: 'deliverable_draft',
      sourceResourceId: result.draft.record.draftId,
      sourceVersion: 1,
      category: 'approval_required',
      title: `待复核交付件：${result.draft.record.title}`,
      summary: `品牌单页 v${result.draft.record.version}（仅内部审阅），请核对摘要后决定核准或退回。`,
      isRead: false,
      closed: false,
      approvalSigned: false,
      revokedAt: null,
      createdAt: nowIso,
    }));

  const primaryInboxItem =
    createdInboxItems.find((i) => i.recipientActorId === actor.actorId) ??
    createdInboxItems[0] ??
    null;

  const receipt = await prepareDraftCreationReceipt({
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
      inboxItem: primaryInboxItem,
      inboxItems: createdInboxItems,
    },
  });

  const idemRec = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    outcomeStatus: 'completed',
    status: receipt.init.status,
    body: receipt.body,
    etagVersion: result.draft.record.version,
    createdAt: new Date().toISOString(),
  } satisfies StoredIdempotencyRecord;

  let pgReplayedRecord: { status: number; body: Record<string, unknown> } | null =
    null;
  try {
    await withCorePersistenceTransaction(runtime, async (tx) => {
      const pgRes = await tx.reserveIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
      });
      if (pgRes.kind === 'replay') {
        pgReplayedRecord = {
          status: pgRes.record.status,
          body: pgRes.record.body,
        };
        return;
      }
      await tx.upsertDeliverableDraft(result.draft, {
        stagedArtifactEntry: result.stagedArtifactEntry,
      });
      for (const inb of createdInboxItems) {
        await tx.upsertInboxItem(inb, null);
      }
      await tx.finalizeIdempotency(idemRec);
    });
  } catch (err) {
    releaseInFlight();
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  if (pgReplayedRecord) {
    releaseInFlight();
    const replay = pgReplayedRecord as {
      status: number;
      body: Record<string, unknown>;
    };
    return NextResponse.json(replay.body, {
      status: replay.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
      },
    });
  }

  store.publishGeneratedDraft(result.draft, result.stagedArtifactEntry);
  for (const inb of createdInboxItems) {
    runtime.publishInboxItem(inb);
  }
  runtime.recordIdempotency(idemRec);
  return new NextResponse(receipt.serializedBody, receipt.init);
}
