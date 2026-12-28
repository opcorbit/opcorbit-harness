import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { AssignmentWorkspace } from '@features/assignment';

export default function AssistantPage() {
  const fixtures = loadSyntheticFixtures();

  return (
    <AssignmentWorkspace
      fixtures={fixtures}
      initialExecutionMode={fixtures.tenant.defaultExecutionMode}
    />
  );
}
