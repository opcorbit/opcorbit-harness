import { NextResponse } from 'next/server';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  persistArtifactReceiptToPg,
  requireAuthContext,
} from '@/http';
import { getArtifactVault, type FetchArtifactAction } from '@/artifacts';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

/**
 * Per-request authorized immutable artifact preview/download route:
 * - Nonexistent or unauthorized artifactId -> byte-identical G05 Uniform 404 (constant-work).
 * - Revoked / invalidated / superseded / stale epoch link -> 410 immediately (#06).
 * - Unapproved or returned-for-revision artifact download -> 403.
 * - External share attempt (?share=external) -> 403 EXTERNAL_SEND_FORBIDDEN.
 */
export async function GET(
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

  const url = new URL(request.url);
  if (
    url.searchParams.get('share') === 'external' ||
    url.searchParams.get('externalSend') === 'true'
  ) {
    return NextResponse.json(
      {
        ok: false,
        status: 403,
        code: 'EXTERNAL_SEND_FORBIDDEN',
        message: '禁止外发（仅内部签收）：不可变交付件禁止生成外部共享链接或自动分享',
        requestId,
        operationId: null,
        clearClientCache: false,
      },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  getDeliverableStore();
  const vault = getArtifactVault();
  const { id } = await context.params;
  const { actor, session } = auth.context;
  const modeParam = url.searchParams.get('mode');
  const action: FetchArtifactAction =
    modeParam === 'preview' ? 'preview' : 'download';

  const entrySnapshot = vault.getEntrySnapshot(id);
  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    entrySnapshot?.record.opportunityId ?? null,
  );

  const result = vault.authorizeAndFetchArtifact({
    actor,
    artifactId: id,
    action,
    requestId,
    currentControlEpoch,
    callerSessionId: session?.sessionId ?? null,
    isSessionRevoked: (sid) =>
      runtime.controlPlane.isSessionRevoked(sid) ||
      runtime.getActiveSession(sid) === null,
  });

  if (!result.ok) {
    if (result.status === 404) {
      return new NextResponse(result.serializedBody, {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    if (result.status === 410) {
      return NextResponse.json(
        {
          ok: false,
          status: 410,
          code: result.code,
          message: result.message,
          requestId,
          operationId: null,
          clearClientCache: result.code === 'CONTROL_EPOCH_REVOKED',
        },
        {
          status: 410,
          headers: {
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    return apiErrorResponse({
      status: result.status,
      code:
        result.status === 403
          ? 'FORBIDDEN_ACTION'
          : 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: `${result.code}: ${result.message}`,
      requestId,
    });
  }

  try {
    await persistArtifactReceiptToPg(runtime, result.receipt);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: result.record.version,
    headers: {
      'X-Content-SHA256': result.record.sha256Digest,
      'X-Server-Release-Receipt': result.receipt.serverReleaseReceiptId,
    },
    meta: buildDefaultMeta({
      workRev: result.record.evidenceVersion,
      policyEpoch: Math.max(
        runtime.getTenantPolicyEpoch(actor.tenantId),
        result.record.policyEpoch,
      ),
      controlEpoch: currentControlEpoch,
      allowedActions: ['verify_reopen'],
      blockingReasons: ['external_distribution_forbidden'],
    }),
    data: {
      artifact: result.record,
      contentUtf8: result.contentUtf8,
      receipt: result.receipt,
      authCheck: result.authCheck,
      localSaveProofRequired: true,
    },
  });
}
