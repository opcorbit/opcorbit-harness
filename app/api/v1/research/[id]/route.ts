import { getResearchP11Engine } from '@/domain/conversations/research-p11';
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
  const engine = getResearchP11Engine();
  const run = engine.getResearchRun(actor.tenantId, id);

  if (!run || !runtime.policy.canAccessProject(actor, run.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: engine.getTenantVersion(actor.tenantId),
    meta: buildDefaultMeta({
      workRev: run.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['request_followup'],
    }),
    data: {
      research: run,
    },
  });
}
