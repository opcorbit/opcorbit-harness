'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ArrowUpRight,
  CheckCheck,
  Inbox as InboxIcon,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { defaultScopedCache } from '@/client-runtime';
import { Badge, Button, Card } from '@/ui/harness';
import {
  applyPeerResolvedRefresh,
  clearInboxOnRevocation,
  createInitialInboxState,
  filterInboxItems,
  markInboxItemReadOnly,
  type InboxProjectionState,
  type InboxTriageFilter,
} from './model';
import { IncidentTriagePanel } from './IncidentTriagePanel';
import { SyntheticMailCapturePanel } from './SyntheticMailCapturePanel';

const FILTER_TABS: Array<{ id: InboxTriageFilter; label: string }> = [
  { id: 'all_pending', label: '全部待处理' },
  { id: 'approval', label: '审批/拍板' },
  { id: 'risk_revoke', label: '风险与撤权' },
  { id: 'read', label: '已读' },
];

export function InboxView() {
  const [state, setState] = useState<InboxProjectionState>(() =>
    createInitialInboxState(),
  );
  const [activeFilter, setActiveFilter] =
    useState<InboxTriageFilter>('all_pending');

  useEffect(() => {
    if (!state.revokedCleared) {
      defaultScopedCache.set(
        { tenantId: state.tenantId, opportunityId: 'opp_alpha_001' },
        'inbox_projection_items',
        state.items,
      );
    }
    return defaultScopedCache.subscribeRevocation(() => {
      setState((prev) => clearInboxOnRevocation(prev));
    });
  }, [state.items, state.revokedCleared, state.tenantId]);

  const handleInstantRevocationClear = () => {
    defaultScopedCache.clearAllOnRevocation();
  };

  if (state.revokedCleared) {
    return (
      <Card
        title="收件箱已即时撤权清屏（G05 授权投影保护）"
        subtitle="未授权计数已隐藏"
      >
        <div
          className="notice warn"
          role="alert"
          data-testid="inbox-revoked-cleared"
          style={{ marginBottom: 14 }}
        >
          <ShieldAlert size={16} aria-hidden="true" />
          <div className="grow">
            <strong>
              会话或商机权限已撤销：本端受限待办、来源引用与未读计数已立即清空。
            </strong>
            <div>
              收件箱不保留任何未授权数字或历史缓存摘要，避免形成存在性侧信道（G05）。
            </div>
          </div>
        </div>
        <div className="h wrap" style={{ gap: 10 }}>
          <Link href="/login" className="btn primary" style={{ minHeight: 44 }}>
            重新登录并获取授权投影
          </Link>
          <Button
            data-testid="inbox-restore-demo-btn"
            style={{ minHeight: 44 }}
            onClick={() => setState(createInitialInboxState())}
          >
            恢复合成演示投影
          </Button>
        </div>
      </Card>
    );
  }

  const pendingAllCount = filterInboxItems(state.items, 'all_pending').length;
  const approvalCount = filterInboxItems(state.items, 'approval').length;
  const riskCount = filterInboxItems(state.items, 'risk_revoke').length;
  const readCount = filterInboxItems(state.items, 'read').length;

  const counts: Record<InboxTriageFilter, number> = {
    all_pending: pendingAllCount,
    approval: approvalCount,
    risk_revoke: riskCount,
    read: readCount,
  };

  const visibleItems = filterInboxItems(state.items, activeFilter);

  return (
    <div
      data-testid="inbox-root"
      style={{ display: 'grid', gap: 16, minWidth: 0 }}
    >
      {/* Top Invariant & Projection Header */}
      <Card
        title="收件箱变化投影（仅当前身份获准范围）"
        subtitle={`caller: ${state.callerActorId} · controlEpoch #${state.controlEpoch}`}
        pretty
      >
        <div className="h wrap" style={{ gap: 8, marginBottom: 12 }}>
          <Badge tone="warn" >
            <ShieldCheck size={13} aria-hidden="true" />
            <span>已读不代表已批准 · 无第二份决定</span>
          </Badge>
          <Badge tone="info">
            <InboxIcon size={13} aria-hidden="true" />
            <span data-testid="inbox-authorized-count">
              授权待处理 {pendingAllCount} 项（不暴露未授权总数）
            </span>
          </Badge>
        </div>

        <p style={{ fontSize: 13, marginBottom: 14 }}>
          收件箱仅作为工作项与商机变化的只读投影入口。所有正式拍板、放行与人工结案均回归工作项/商机唯一权威位置；触发撤权后本页所有受限项与计数即时清零。
        </p>

        <div className="h wrap" style={{ gap: 10 }}>
          <Button
            data-testid="inbox-peer-refresh-btn"
            onClick={() => setState((prev) => applyPeerResolvedRefresh(prev))}
            style={{ minHeight: 44 }}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>同步同行先处理刷新（US-002）</span>
          </Button>
          <Button
            variant="primary"
            data-testid="inbox-revoke-clear-btn"
            onClick={handleInstantRevocationClear}
            style={{ minHeight: 44 }}
          >
            <ShieldAlert size={14} aria-hidden="true" />
            <span>立即撤权清屏（G05）</span>
          </Button>
        </div>

        {state.lastSyncNotice && (
          <div
            className="notice soft"
            role="status"
            data-testid="inbox-sync-notice"
            style={{ marginTop: 12, fontSize: 12.5 }}
          >
            <span>{state.lastSyncNotice}</span>
          </div>
        )}
      </Card>

      {/* Triage Filter Bar */}
      <div
        role="tablist"
        aria-label="收件箱分类筛选"
        className="h wrap"
        style={{ gap: 8 }}
      >
        {FILTER_TABS.map((tab) => {
          const selected = activeFilter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`inbox-filter-${tab.id}`}
              className={`btn${selected ? ' primary' : ''}`}
              style={{ minHeight: 44 }}
              onClick={() => setActiveFilter(tab.id)}
            >
              <span>{tab.label}</span>
              <span
                className="mono"
                style={{
                  color: selected ? 'var(--inverse)' : 'var(--mut)',
                  fontWeight: 600,
                }}
              >
                {counts[tab.id]}
              </span>
            </button>
          );
        })}
      </div>

      {/* Projection List */}
      <Card
        title={`当前筛选：${FILTER_TABS.find((t) => t.id === activeFilter)?.label ?? ''}`}
        subtitle={`共 ${visibleItems.length} 条授权记录`}
      >
        {visibleItems.length === 0 ? (
          <div className="notice soft" data-testid="inbox-empty-state">
            <span>当前筛选下暂无待处理投影项。</span>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 10 }}>
            {visibleItems.map((item) => (
              <article
                key={item.itemId}
                className="rowbox"
                data-testid={`inbox-item-${item.itemId}`}
                data-approval-state={item.approvalState}
                data-read-state={item.read ? 'read' : 'unread'}
              >
                <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
                  <div className="h wrap" style={{ gap: 6 }}>
                    <Badge
                      tone={item.category === 'risk_revoke' ? 'warn' : 'info'}
                    >
                      {item.category === 'risk_revoke'
                        ? '风险与撤权'
                        : '审批/拍板'}
                    </Badge>
                    <Badge tone={item.read ? 'neutral' : 'ai'}>
                      {item.read
                        ? '已读（未代签）'
                        : '待处理'}
                    </Badge>
                    <small className="mono">
                      {item.sourceRef} · v{item.changeVersion}
                    </small>
                  </div>

                  <h3 style={{ fontSize: 15, overflowWrap: 'anywhere' }}>
                    {item.title}
                  </h3>
                  <p style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
                    {item.summary}
                  </p>

                  <div className="h wrap" style={{ gap: 10, marginTop: 2 }}>
                    <Link
                      href={item.deepLinkHref}
                      className="btn primary"
                      data-testid={`inbox-deeplink-${item.itemId}`}
                      style={{ minHeight: 44 }}
                    >
                      <span>{item.deepLinkLabel}</span>
                      <ArrowUpRight size={14} aria-hidden="true" />
                    </Link>

                    {!item.read && (
                      <Button
                        data-testid={`inbox-mark-read-${item.itemId}`}
                        onClick={() =>
                          setState((prev) =>
                            markInboxItemReadOnly(prev, item.itemId),
                          )
                        }
                        style={{ minHeight: 44 }}
                      >
                        <CheckCheck size={14} aria-hidden="true" />
                        <span>标记已读（不代表已批准）</span>
                      </Button>
                    )}
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </Card>

      <div data-testid="inbox-incident-triage-mount">
        <IncidentTriagePanel />
      </div>

      <div data-testid="inbox-synthetic-mail-capture-mount" style={{ marginTop: 18 }}>
        <SyntheticMailCapturePanel />
      </div>
    </div>
  );
}
