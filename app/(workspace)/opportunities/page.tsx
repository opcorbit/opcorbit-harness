import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  OpportunityIndexView,
  listAuthorizedOpportunitySummaries,
} from '@features/opportunity';

export default function OpportunitiesPage() {
  const fixtures = loadSyntheticFixtures();
  const summaries = listAuthorizedOpportunitySummaries(fixtures);
  const primaryActor =
    fixtures.actors.find((actor) => actor.actorId === 'approver_a') ??
    fixtures.actors[0]!;

  return (
    <OpportunityIndexView
      tenantName={fixtures.tenant.displayName}
      actorDisplayName={primaryActor.displayName}
      opportunities={summaries}
      initialExecutionMode={fixtures.tenant.defaultExecutionMode}
    />
  );
}
