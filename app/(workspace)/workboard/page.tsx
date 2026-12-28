import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { WorkbenchShell } from '@features/shell';
import { WorkboardView } from '@features/workboard';

export default function WorkboardPage() {
  const fixtures = loadSyntheticFixtures();

  return (
    <WorkbenchShell
      initialSection="workboard"
      activeTenantLabel={fixtures.tenant.displayName}
      activeProjectLabel="项目甲 · S1 单活工作项看板"
      slots={{
        workboard: <WorkboardView />,
      }}
    />
  );
}
