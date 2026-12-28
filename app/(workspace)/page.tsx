import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { WorkbenchShell } from '@features/shell';
import { Badge, Card } from '@/ui/harness';

export default function WorkspaceHomePage() {
  const fixtures = loadSyntheticFixtures();
  const alpha = fixtures.opportunities.opp_alpha_001;
  const beta = fixtures.opportunities.opp_beta_002;

  return (
    <WorkbenchShell
      activeTenantLabel={fixtures.tenant.displayName}
      activeProjectLabel="项目甲 · 合成双商机基线"
      slots={{
        today: (
          <div style={{ display: 'grid', gap: 14 }}>
            <Card
              title="今日工作台"
              subtitle="按授权范围展示"
              pretty
            >
              <p>
                按当前授权范围进入工作区。原台账严格只读，未授权商机不出现在搜索结果、计数或实时进度中。
              </p>
            </Card>
            <Card title="待核商机摘要" subtitle="合成演示数据">
              <div className="rowbox">
                <div className="between">
                  <div>
                    <h3>{alpha.title}</h3>
                    <p>
                      存在 {alpha.conflicts.length} 项报价冲突、
                      {alpha.missingEvidence.length} 项待补证据（含过期日期与测试样机边界）。
                    </p>
                  </div>
                  <Badge tone="warn">待补证</Badge>
                </div>
              </div>
              <div className="rowbox">
                <div className="between">
                  <div>
                    <h3>{beta.title}</h3>
                    <p>完全隔离的对照商机 B，用于验证换证与撤权零串扰。</p>
                  </div>
                  <Badge tone="good">独立对照</Badge>
                </div>
              </div>
            </Card>
          </div>
        ),
        opportunity: (
          <Card
            title="03 商机查证与证据面板"
            subtitle={`证据版本 v${alpha.evidenceVersion}`}
          >
            <p style={{ marginBottom: 12 }}>
              仅呈现当前身份获准可见的证据与依赖状态；后台全量失效与前台授权投影分离判定。
            </p>
            {alpha.evidence.map((ev) => (
              <div key={ev.evidenceId} className="rowbox">
                <div className="between">
                  <div>
                    <h3>{ev.sourceTitle}</h3>
                    <p>{ev.excerpt}</p>
                  </div>
                  <Badge tone={ev.expired ? 'bad' : 'info'}>
                    {ev.expired ? '已过期' : ev.observedDate}
                  </Badge>
                </div>
              </div>
            ))}
          </Card>
        ),
        assignment: (
          <Card
            title="主助手对话与选模"
            subtitle="预选零调用"
          >
            <p>
              支持内部自用（agy / Codex）、企业 BYOK 与私有化 N1X vLLM
              单次单路径显式选择；预选、查看与解释已有依据零推理调用。
            </p>
          </Card>
        ),
        workboard: (
          <Card
            title="S1 单活工作项看板"
            subtitle="单层 ≤ 8 节点 · 禁递归"
          >
            <p>
              工作项保存唯一权威决定；支持独立盲审、按支补缺与永久待核负责人「人工结案」局部解冻。
            </p>
          </Card>
        ),
        inbox: (
          <Card
            title="收件箱授权投影"
            subtitle="已读不代签"
          >
            <p>
              按来源号与变化版本归并展示待办与升级提醒；权限回收时立即移除消息、引用、摘要与计数。
            </p>
          </Card>
        ),
      }}
    />
  );
}
