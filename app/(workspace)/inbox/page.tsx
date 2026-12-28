import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { WorkbenchShell } from '@features/shell';
import { InboxView } from '@features/inbox';

export default function InboxPage() {
  const fixtures = loadSyntheticFixtures();

  return (
    <WorkbenchShell
      initialSection="inbox"
      activeTenantLabel={fixtures.tenant.displayName}
      activeProjectLabel="项目甲 · 收件箱授权投影"
      slots={{
        inbox: <InboxView />,
      }}
    />
  );
}
