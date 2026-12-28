import { NextResponse } from 'next/server';
import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  requireAuthContext,
} from '@/http';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

/**
 * G05 Constant-Work Deliverable Lookup:
 * Unauthorized existing draftId and nonexistent draftId return byte-identical 404.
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

  const draft = lookup.value;
  const diff = store.getDiffForDraft(draft.record.draftId);

  return apiSuccessResponse({
    requestId,
    etagVersion: draft.record.version,
    meta: buildDefaultMeta({
      workRev: draft.record.evidenceVersion,
      policyEpoch: draft.record.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(
        actor.tenantId,
        draft.record.opportunityId,
      ),
      allowedActions:
        draft.record.status === 'draft_pending_review'
          ? ['return_for_revision', 'approve_internal_only']
          : draft.record.status === 'returned_for_revision'
            ? ['redraft_deliverable_version']
            : draft.record.status === 'approved_internal_only'
              ? ['download_artifact', 'verify_reopen']
              : ['reverify_opportunity_03'],
      blockingReasons:
        draft.record.status === 'invalidated'
          ? ['deliverable_invalidated']
          : ['external_distribution_forbidden'],
    }),
    data: {
      deliverable: draft,
      diff,
    },
  });
}
