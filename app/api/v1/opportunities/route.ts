import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  requireAuthContext,
} from '@/http';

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

  const { actor } = auth.context;
  const opportunities = runtime
    .listAuthorizedOpportunities(actor)
    .map((opp) => runtime.projectOpportunityForActor(actor, opp));

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['view_opportunity'],
    }),
    data: {
      opportunities,
      authorizedTotalCount: opportunities.length,
    },
  });
}
