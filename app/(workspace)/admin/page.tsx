import { cookies } from 'next/headers';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { AdminConsole, type AdminInitialData } from '@features/administration';
import { WorkbenchShell } from '@features/shell';
import { getAgentLifecycleService } from '@/domain/agents';
import { SESSION_COOKIE_NAME } from '@/http';

export const dynamic = 'force-dynamic';

export default async function AdminPage() {
  const fixtures = loadSyntheticFixtures();
  const service = getAgentLifecycleService();
  const tenantId = fixtures.tenant.tenantId;
  const defaultActor = fixtures.actors[0]!;
  const bots = await service.listBots(tenantId);

  const initialData: AdminInitialData = {
    tenantId,
    tenantDisplayName: fixtures.tenant.displayName,
    actorId: defaultActor.actorId,
    allowedProjects: [
      { projectId: 'proj_synth_pilot_a', label: '项目甲 · 商机试点' },
      { projectId: 'proj_synth_pilot_b', label: '项目乙 · 扩展试点' },
    ],
    bots,
    templates: service.listTemplates(),
    channels: service.listConnectedChannels(),
  };

  const cookieStore = await cookies();
  const hasLiveSession = cookieStore.has(SESSION_COOKIE_NAME);

  return (
    <WorkbenchShell
      initialSection="administration"
      initialExecutionMode={fixtures.tenant.defaultExecutionMode}
      activeTenantLabel={fixtures.tenant.displayName}
      activeProjectLabel="企业助手与运行路径管理"
      slots={{
        administration: (
          <AdminConsole
            initialData={initialData}
            hasLiveSession={hasLiveSession}
          />
        ),
      }}
    />
  );
}
