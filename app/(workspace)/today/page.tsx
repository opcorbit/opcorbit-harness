import { cookies } from 'next/headers';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { TodayWorkspace, buildTodayInitialData } from '@features/today';
import { SESSION_COOKIE_NAME } from '@/http';

export default async function TodayPage() {
  const fixtures = loadSyntheticFixtures();
  const initialData = buildTodayInitialData(fixtures);
  const cookieStore = await cookies();
  const hasLiveSession = cookieStore.has(SESSION_COOKIE_NAME);

  return (
    <TodayWorkspace
      initialData={initialData}
      initialExecutionMode={fixtures.tenant.defaultExecutionMode}
      hasLiveSession={hasLiveSession}
    />
  );
}
