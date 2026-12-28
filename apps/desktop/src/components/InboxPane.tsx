import { ArrowRight, Inbox, ShieldAlert } from 'lucide-react';
import type { InboxProjectionItem, WorkspaceSection } from '../data/syntheticFixtures';

export interface InboxPaneProps {
  items: InboxProjectionItem[];
  revokedCleared: boolean;
  onNavigate: (section: WorkspaceSection) => void;
}

export function InboxPane({ items, revokedCleared, onNavigate }: InboxPaneProps) {
  if (revokedCleared) {
    return (
      <div className="notice warn" role="alert">
        <ShieldAlert size={16} aria-hidden="true" />
        <div>
          <strong>收件箱投影已清空（C01 / G05）</strong>
          <div>失权期间不展示任何历史通知计数、标题或关联商机提示。</div>
        </div>
      </div>
    );
  }

  return (
    <section className="tile stack">
      <div className="between wrap">
        <div className="h">
          <Inbox size={16} aria-hidden="true" />
          <h3>收件箱（G05 授权投影 · 严格剔除隐藏依赖元数据）</h3>
        </div>
        <span className="chip tone-info">已授权条目：{items.length} · hiddenDependencyMetadataPresent: false</span>
      </div>

      {items.map((item) => (
        <div key={item.id} className="rowbox">
          <div className="between wrap" style={{ marginBottom: 4 }}>
            <div className="h wrap">
              <span className={`chip tone-${item.severity}`}>{item.source}</span>
              <strong>{item.title}</strong>
            </div>
            <button
              type="button"
              className="btn"
              onClick={() => onNavigate(item.targetSection)}
            >
              <span>{item.actionLabel}</span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>
          </div>
          <p style={{ fontSize: 12.5 }}>{item.detail}</p>
          <div className="h" style={{ marginTop: 4, gap: 12 }}>
            <small>商机：{item.opportunityId}</small>
            <small>时间：{item.timestamp}</small>
          </div>
        </div>
      ))}
    </section>
  );
}
