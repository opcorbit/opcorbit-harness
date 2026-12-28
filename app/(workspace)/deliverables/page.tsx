import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  DeliverablesWorkspace,
  buildDeliverablesInitialModel,
} from '@features/deliverables';

export default function DeliverablesPage() {
  const fixtures = loadSyntheticFixtures();
  const initialModel = buildDeliverablesInitialModel(fixtures);

  return <DeliverablesWorkspace initialModel={initialModel} />;
}
