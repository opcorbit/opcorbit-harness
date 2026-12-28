import {
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  getRuntimeState,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const url = new URL(request.url);
  const query = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  const scopedOpportunityId = url.searchParams.get('opportunityId')?.trim() || null;

  if (scopedOpportunityId) {
    const scopedOpp = runtime.getAuthorizedOpportunity(actor, scopedOpportunityId);
    if (!scopedOpp) {
      // G05: uniform 404 for unauthorized or nonexistent opportunity scope
      return uniformNotFoundResponse(requestId);
    }
  }

  const authorizedOpps = scopedOpportunityId
    ? [runtime.getAuthorizedOpportunity(actor, scopedOpportunityId)!]
    : runtime.listAuthorizedOpportunities(actor);

  const filteredOpps = authorizedOpps
    .map((opp) => runtime.projectOpportunityForActor(actor, opp))
    .filter((opp) => {
      if (!query) return true;
      const haystack = [
        opp.opportunityId,
        opp.codeName,
        opp.title,
        ...opp.evidence.map((e) => `${e.sourceTitle} ${e.excerpt}`),
        ...opp.missingEvidence.map((m) => m.description),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });

  const authorizedWorkGraphs = runtime
    .listAuthorizedWorkGraphs(actor)
    .filter((wg) => {
      if (!query) return true;
      const haystack = [
        wg.graph.workItemId,
        ...wg.graph.nodes.map((n) => `${n.nodeId} ${n.title}`),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });

  const authorizedInbox = runtime.listAuthorizedInbox(actor).filter((item) => {
    if (scopedOpportunityId && item.sourceResourceId !== scopedOpportunityId) {
      return false;
    }
    if (!query) return true;
    return `${item.title} ${item.summary}`.toLowerCase().includes(query);
  });

  const todayActions = filteredOpps.flatMap((opp) =>
    opp.missingEvidence.map((missing) => ({
      actionId: `act_${opp.opportunityId}_${missing.itemKey}`,
      opportunityId: opp.opportunityId,
      title: `补齐证据：${missing.description}`,
      blocksStage04Release: missing.blocksStage04Release,
    })),
  );

  const progressCounts = runtime.computeAuthorizedProgressCounts(
    actor,
    scopedOpportunityId ?? undefined,
  );

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, scopedOpportunityId),
      allowedActions: ['search_scoped', 'inspect_opportunity', 'supplement_evidence'],
    }),
    data: {
      scope: {
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        query: query || null,
        opportunityId: scopedOpportunityId,
      },
      pendingItems: authorizedInbox.filter((i) => !i.closed),
      todayActions,
      opportunities: filteredOpps,
      workItems: authorizedWorkGraphs.map((wg) => ({
        workItemId: wg.graph.workItemId,
        projectId: wg.graph.projectId,
        workRev: wg.graph.workRev,
        planRev: wg.graph.planRev,
        graphRev: wg.graph.graphRev,
        nodeCount: wg.graph.nodes.length,
        pausedBeforeHumanApproval: wg.pausedBeforeHumanApproval,
        tightenedPlanOnly: wg.tightenedPlanOnly,
      })),
      summaryCounts: {
        authorizedOpportunityCount: filteredOpps.length,
        authorizedPendingInboxCount: authorizedInbox.filter((i) => !i.closed).length,
        authorizedTodayActionCount: todayActions.length,
        ...progressCounts,
      },
    },
  });
}
