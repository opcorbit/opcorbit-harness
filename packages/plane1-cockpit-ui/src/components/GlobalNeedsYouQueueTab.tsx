'use client';

import { useMemo, useState } from 'react';
import { Inbox } from 'lucide-react';
import { resolveDecisionVisualState } from '../adapters/stateGuards';
import type {
  DecisionDoubleConfirmChallenge,
  DecisionSubmitPayload,
  DecisionSubmitResult,
  NeedsYouDecisionItem,
  PersistentBotItem,
} from '../types';
import { NeedsYouDecisionCard } from './NeedsYouDecisionCard';

export interface GlobalNeedsYouQueueTabProps {
  bots: readonly PersistentBotItem[];
  decisions: readonly NeedsYouDecisionItem[];
  onMarkDecisionRead?: (decisionId: string) => void | Promise<void>;
  onInitiateDecisionConfirm?: (
    decisionId: string,
  ) => Promise<DecisionDoubleConfirmChallenge>;
  onSubmitDecision: (
    payload: DecisionSubmitPayload,
  ) => Promise<DecisionSubmitResult>;
  readOnly?: boolean;
  onLookupDecision?: (decisionId: string) => Promise<DecisionSubmitResult>;
  onSessionRevoked?: (reason: string) => void;
}

export function GlobalNeedsYouQueueTab({
  bots,
  decisions,
  onMarkDecisionRead,
  onInitiateDecisionConfirm,
  onSubmitDecision,
  onSessionRevoked,
  onLookupDecision,
  readOnly,
}: GlobalNeedsYouQueueTabProps) {
  const [selectedBotFilter, setSelectedBotFilter] = useState<string>('all');
  const [showResolved, setShowResolved] = useState(false);

  const categorized = useMemo(() => {
    return decisions.filter((item) => item.state !== 'access_lost').map((item) => ({
      item,
      resolvedState: resolveDecisionVisualState(item.state, item.receipt),
    }));
  }, [decisions]);

  const pendingCount = categorized.filter(
    (x) =>
      x.resolvedState === 'read' || x.resolvedState === 'pending_verify' || x.resolvedState === 'answer_pending',
  ).length;

  const visibleItems = categorized.filter((entry) => {
    if (
      selectedBotFilter !== 'all' &&
      entry.item.botId !== selectedBotFilter
    ) {
      return false;
    }
    if (
      !showResolved &&
      !['read', 'pending_verify', 'answer_pending', 'recorded_execution_pending'].includes(entry.resolvedState)
    ) {
      return false;
    }
    return true;
  });

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      data-testid="global-needs-you-queue-tab"
    >
      <div className="p1-between">
        <span className="p1-row" style={{ fontWeight: 600, fontSize: 12 }}>
          <Inbox size={13} aria-hidden="true" />
          <span>跨 5 Bot 全局待拍板队列 ({pendingCount})</span>
        </span>
        <label className="p1-row" style={{ fontSize: 11.5, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={showResolved}
            onChange={(e) => setShowResolved(e.target.checked)}
          />
          <span>含已落库/已撤权</span>
        </label>
      </div>

      {/* Bot Filter Chips */}
      <div className="p1-row" style={{ flexWrap: 'wrap' }}>
        <button
          type="button"
          className={
            selectedBotFilter === 'all' ? 'p1-btn p1-btn-primary' : 'p1-btn'
          }
          style={{ fontSize: 11.5 }}
          onClick={() => setSelectedBotFilter('all')}
        >
          全部 ({categorized.length})
        </button>
        {bots.map((bot) => {
          const countForBot = categorized.filter(({ item }) => item.botId === bot.id).length;
          return (
            <button
              key={bot.id}
              type="button"
              className={
                selectedBotFilter === bot.id
                  ? 'p1-btn p1-btn-primary'
                  : 'p1-btn'
              }
              style={{ fontSize: 11.5 }}
              onClick={() => setSelectedBotFilter(bot.id)}
            >
              {bot.name} ({countForBot})
            </button>
          );
        })}
      </div>

      {visibleItems.length === 0 ? (
        <div className="p1-muted" data-testid="global-needs-you-empty">
          当前筛选条件下无待处理拍板项。
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {visibleItems.map(({ item }) => (
            <NeedsYouDecisionCard
              key={item.id}
              decision={item}
              compact
              onMarkDecisionRead={onMarkDecisionRead}
              onInitiateDecisionConfirm={onInitiateDecisionConfirm}
              onSubmitDecision={onSubmitDecision}
              onLookupDecision={onLookupDecision}
              readOnly={readOnly}
              onSessionRevoked={onSessionRevoked}
            />
          ))}
        </div>
      )}
    </div>
  );
}
