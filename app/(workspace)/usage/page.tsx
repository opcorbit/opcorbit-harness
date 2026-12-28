import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { WorkbenchShell } from '@features/shell';
import { UsageWorkspace } from '@features/usage';
import { getMeteringRuntime } from '@/ai/metering';

export const dynamic = 'force-dynamic';

export default function UsagePage() {
  const fixtures = loadSyntheticFixtures();
  const defaultActor =
    fixtures.actors.find((a) => a.actorId === 'approver_a') ??
    fixtures.actors[0]!;

  const metering = getMeteringRuntime();
  const summary = metering.rollup.summarizeForActor(defaultActor, {
    period: 'all',
    timezone: 'Asia/Shanghai',
  });
  const accounts = metering.listAuthorizedAccounts(defaultActor);
  const limits = metering.budgetGuard.listLimits({
    tenantId: defaultActor.tenantId,
    allowedProjectIds: defaultActor.allowedProjectIds,
  });
  const reservations = metering.listAuthorizedReservations(defaultActor);

  return (
    <WorkbenchShell
      initialSection="usage"
      activeTenantLabel={fixtures.tenant.displayName}
      activeProjectLabel="项目甲 · 用量与费用台账"
      slots={{
        usage: (
          <UsageWorkspace
            initialData={{
              summary,
              scopeVisibility: {
                actorId: defaultActor.actorId,
                actorRole: defaultActor.role,
                isOrgWide: defaultActor.role === 'sme_owner',
                visibilityLabel:
                  defaultActor.role === 'sme_owner'
                    ? '全企业授权视图'
                    : '仅展示当前成员获准访问的项目范围',
              },
              accounts,
              limits,
              reservations,
            }}
          />
        ),
      }}
    />
  );
}
