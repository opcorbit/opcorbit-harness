import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  OpportunityDetailView,
  resolveOpportunityById,
} from '@features/opportunity';
import { SESSION_COOKIE_NAME } from '@/http';

export default async function OpportunityDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const fixtures = loadSyntheticFixtures();
  const lookup = resolveOpportunityById(fixtures, id);

  if (!lookup.found) {
    notFound();
  }

  const cookieStore = await cookies();
  const hasLiveSession = cookieStore.has(SESSION_COOKIE_NAME);

  return (
    <OpportunityDetailView
      requestedId={id}
      lookup={lookup}
      initialExecutionMode={fixtures.tenant.defaultExecutionMode}
      hasLiveSession={hasLiveSession}
    />
  );
}
