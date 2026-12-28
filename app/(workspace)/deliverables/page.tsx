import { cookies } from 'next/headers';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  DeliverablesWorkspace,
  buildDeliverablesInitialModel,
} from '@features/deliverables';
import { SESSION_COOKIE_NAME } from '@/http';

export const dynamic = 'force-dynamic';

export default async function DeliverablesPage() {
  const fixtures = loadSyntheticFixtures();
  const initialModel = buildDeliverablesInitialModel(fixtures);
  const cookieStore = await cookies();
  const hasLiveSession = cookieStore.has(SESSION_COOKIE_NAME);

  return (
    <DeliverablesWorkspace
      initialModel={initialModel}
      hasLiveSession={hasLiveSession}
    />
  );
}
