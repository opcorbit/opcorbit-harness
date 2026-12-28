import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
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
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const opp = runtime.getAuthorizedOpportunity(actor, id);

  if (!opp) {
    // G05: byte-identical uniform 404 for unauthorized and nonexistent IDs
    return uniformNotFoundResponse(requestId);
  }

  const projected = runtime.projectOpportunityForActor(actor, opp);
  const verificationSummary = runtime.buildVerificationSummary(actor, opp);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    opp.opportunityId,
  );

  return apiSuccessResponse({
    requestId,
    etagVersion: opp.evidenceVersion,
    meta: buildDefaultMeta({
      workRev: opp.evidenceVersion,
      policyEpoch: opp.policyEpoch,
      controlEpoch,
      allowedActions: ['supplement_evidence', 'invalidate_revision'],
      blockingReasons: opp.missingEvidence
        .filter((m) => m.blocksStage04Release)
        .map((m) => m.description),
    }),
    data: {
      opportunity: projected,
      verificationSummary,
    },
  });
}
