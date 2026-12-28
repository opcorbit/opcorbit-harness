import { useState } from 'react';
import { ArrowRight, CheckCircle2, Clock3, Lock, Search, ShieldAlert } from 'lucide-react';
import {
  SCOPED_SEARCH_CORPUS,
  SYNTHETIC_TENANT,
  TODAY_TASKS,
  type WorkspaceSection,
} from '../data/syntheticFixtures';

export interface TodayPaneProps {
  onNavigate: (section: WorkspaceSection) => void;
  revokedCleared: boolean;
}

export function TodayPane({ onNavigate, revokedCleared }: TodayPaneProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterCategory, setFilterCategory] = useState<'all' | 'pending' | 'approved'>('all');
  const [blockedLinkAlert, setBlockedLinkAlert] = useState<string | null>(null);

  if (revokedCleared) {
    return (
      <div className="notice warn" role="alert">
        <ShieldAlert size={16} aria-hidden="true" />
        <div>
          <strong>已触发 C01 撤权清屏（US-001 / US-003）</strong>
          <div>本机缓存的项目甲待办、搜索结果与历史计数已立即清空，防止失权后闪现旧资料。请点击底部「重新验证并恢复合成会话」。</div>
        </div>
      </div>
    );
  }

  // US-003 strict scope filtering: only authorizedProjectIds are searchable
  const authorizedSearchResults = SCOPED_SEARCH_CORPUS.filter((item) => {
    if (!SYNTHETIC_TENANT.authorizedProjectIds.includes(item.projectId as 'proj_synth_pilot_a')) {
      return false;
    }
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.summary.toLowerCase().includes(q) ||
      item.kind.toLowerCase().includes(q)
    );
  });

  const pendingTasks = TODAY_TASKS.filter((t) => t.category !== 'approved_followup');
  const approvedTasks = TODAY_TASKS.filter((t) => t.category === 'approved_followup');

  const visiblePending = filterCategory === 'approved' ? [] : pendingTasks;
  const visibleApproved = filterCategory === 'pending' ? [] : approvedTasks;

  return (
    <div className="stack">
      {/* US-003 Scoped Search Bar */}
      <section className="tile stack" aria-label="按授权范围搜索">
        <div className="between wrap">
          <div>
            <h3>按授权范围搜索（US-003）</h3>
            <small>
              当前授权范围仅限 <code>proj_synth_pilot_a</code>（项目甲）；未授权项目乙的标题、建议与计数全部不可见。
            </small>
          </div>
          <button
            type="button"
            className="btn"
            onClick={() =>
              setBlockedLinkAlert(
                '404 Not Found（均一拒绝 · US-003 / G05）：旧链接 opp_beta_002 (proj_synth_pilot_b) 超出当前成员授权范围，已阻断打开且不泄漏任何存在性元信息。',
              )
            }
          >
            <Lock size={13} aria-hidden="true" />
            <span>模拟打开未授权项目乙旧链接</span>
          </button>
        </div>

        <div className="h" style={{ position: 'relative' }}>
          <Search
            size={14}
            aria-hidden="true"
            style={{ position: 'absolute', left: 10, color: 'var(--mut)' }}
          />
          <input
            aria-label="按授权范围搜索任务、Bot 与稿件"
            className="input"
            style={{ paddingLeft: 32 }}
            placeholder="搜索合成商机 A、Bot 或品牌单页（输入「商机 B」将返回 0 条受控隔离结果）…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        {blockedLinkAlert && (
          <div className="notice bad" role="alert">
            <ShieldAlert size={15} aria-hidden="true" style={{ flex: 'none', marginTop: 2 }} />
            <div className="grow">{blockedLinkAlert}</div>
          </div>
        )}

        <div className="h wrap" style={{ gap: 6 }}>
          <small>
            授权命中 <strong>{authorizedSearchResults.length}</strong> 条（已剔除未授权项目）：
          </small>
          {authorizedSearchResults.length === 0 ? (
            <span className="chip tone-warn">0 条匹配（未授权对象已隔离）</span>
          ) : (
            authorizedSearchResults.map((hit) => (
              <button
                key={hit.id}
                type="button"
                className="btn"
                style={{ padding: '4px 9px', fontSize: 12 }}
                onClick={() => onNavigate(hit.targetSection)}
              >
                <span className="chip tone-info" style={{ padding: '1px 5px', fontSize: 10.5 }}>
                  {hit.kind}
                </span>
                <span>{hit.title}</span>
              </button>
            ))
          )}
        </div>
      </section>

      {/* US-002 & US-070 Today Actionable Workbench */}
      <section className="tile stack" aria-label="今日待处理事项">
        <div className="between wrap">
          <div>
            <h3>今天先处理什么（US-002 / US-070）</h3>
            <small>
              两项待处理各出现一次（1 项待补证 + 1 项待复核），已核准单列跟进；每项直达原证据或待审稿。
            </small>
          </div>
          <div className="h" style={{ gap: 6 }}>
            <button
              type="button"
              className={`btn${filterCategory === 'all' ? ' primary' : ''}`}
              onClick={() => setFilterCategory('all')}
            >
              全部 ({TODAY_TASKS.length})
            </button>
            <button
              type="button"
              className={`btn${filterCategory === 'pending' ? ' primary' : ''}`}
              onClick={() => setFilterCategory('pending')}
            >
              待我处理 ({pendingTasks.length})
            </button>
            <button
              type="button"
              className={`btn${filterCategory === 'approved' ? ' primary' : ''}`}
              onClick={() => setFilterCategory('approved')}
            >
              已核准跟进 ({approvedTasks.length})
            </button>
          </div>
        </div>

        {visiblePending.map((task) => (
          <div key={task.id} className="rowbox">
            <div className="between wrap" style={{ marginBottom: 5 }}>
              <div className="h wrap">
                <span
                  className={`chip ${
                    task.category === 'missing_evidence' ? 'tone-warn' : 'tone-info'
                  }`}
                >
                  <Clock3 size={12} aria-hidden="true" />
                  {task.statusLabel}
                </span>
                <strong>{task.title}</strong>
              </div>
              <button
                type="button"
                className="btn primary"
                onClick={() => onNavigate(task.targetSection)}
              >
                <span>直达处理</span>
                <ArrowRight size={13} aria-hidden="true" />
              </button>
            </div>
            <p style={{ fontSize: 12.5 }}>{task.nextStep}</p>
            <div className="h wrap" style={{ marginTop: 6, gap: 14 }}>
              <small>来源：{task.sourceBot}</small>
              <small>项目：{task.projectLabel}</small>
              <small>负责人：{task.owner}</small>
              <small>更新：{task.updatedAt}</small>
              <code style={{ fontSize: 11 }}>{task.usRef}</code>
            </div>
          </div>
        ))}

        {visibleApproved.length > 0 && (
          <>
            <div className="rule" />
            <div className="caps">已核准稿件 · 准备跟进（独立分列）</div>
            {visibleApproved.map((task) => (
              <div key={task.id} className="rowbox">
                <div className="between wrap" style={{ marginBottom: 4 }}>
                  <div className="h wrap">
                    <span className="chip tone-good">
                      <CheckCircle2 size={12} aria-hidden="true" />
                      {task.statusLabel}
                    </span>
                    <strong>{task.title}</strong>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onNavigate(task.targetSection)}
                  >
                    <span>查看许可详情</span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                </div>
                <p style={{ fontSize: 12.5 }}>{task.nextStep}</p>
                <div className="h wrap" style={{ marginTop: 5, gap: 14 }}>
                  <small>来源：{task.sourceBot}</small>
                  <small>负责人：{task.owner}</small>
                  <small>签发时间：{task.updatedAt}</small>
                </div>
              </div>
            ))}
          </>
        )}
      </section>
    </div>
  );
}
