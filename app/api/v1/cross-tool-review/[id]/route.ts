import { getContinuityD2aG3Engine } from '@/domain/conversations/continuity-d2a-g3';
import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const { id } = await context.params;
  const engine = getContinuityD2aG3Engine();

  const review = engine.getReview(actor.tenantId, id);
  if (review) {
    if (!runtime.policy.canAccessProject(actor, review.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
    const version = engine.getTenantVersion(actor.tenantId);
    return apiSuccessResponse({
      requestId,
      etagVersion: version,
      meta: buildDefaultMeta({
        workRev: version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['submit_tool_review', 'record_revision_disposition'],
      }),
      data: {
        kind: 'cross_tool_review',
        review,
      },
    });
  }

  const provenance = engine.getProvenance(actor.tenantId, id);
  if (provenance) {
    if (!runtime.policy.canAccessProject(actor, provenance.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
    const version = engine.getTenantVersion(actor.tenantId);
    return apiSuccessResponse({
      requestId,
      etagVersion: version,
      meta: buildDefaultMeta({
        workRev: version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['verify_continuation', 'spawn_independent_task'],
      }),
      data: {
        kind: 'session_provenance',
        provenance,
      },
    });
  }

  return uniformNotFoundResponse(requestId);
}
