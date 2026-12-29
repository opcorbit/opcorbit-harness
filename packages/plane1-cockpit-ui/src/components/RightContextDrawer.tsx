'use client';

import { FileDiff, Globe, Inbox, Terminal, X } from 'lucide-react';
import type { TerminalMountAdapter } from '../adapters';
import { formatShortcutLabel } from '../shortcuts/shortcutEngine';
import type {
  BrowserOpsState,
  DecisionDoubleConfirmChallenge,
  DecisionSubmitPayload,
  DecisionSubmitResult,
  DiffFileItem,
  DiffLineAnnotation,
  NeedsYouDecisionItem,
  PersistentBotItem,
  RightDrawerTab,
  ShortcutPlatform,
  TerminalChunk,
} from '../types';
import { BrowserOpsDrawerTab } from './BrowserOpsDrawerTab';
import { DiffReviewDrawerTab } from './DiffReviewDrawerTab';
import { GlobalNeedsYouQueueTab } from './GlobalNeedsYouQueueTab';
import { TerminalDrawerTab } from './TerminalDrawerTab';

export interface RightContextDrawerProps {
  open: boolean;
  activeTab: RightDrawerTab;
  platform: ShortcutPlatform;
  onSelectTab: (tab: RightDrawerTab) => void;
  onClose: () => void;
  diffFiles: readonly DiffFileItem[];
  diffAnnotations?: readonly DiffLineAnnotation[];
  onSendDiffAnnotations: (
    annotations: DiffLineAnnotation[],
  ) => void | Promise<void>;
  terminalChunks: readonly TerminalChunk[];
  terminalCwdLabel?: string | null;
  onTerminalInput?: (input: string) => void | Promise<void>;
  onTerminalClear?: () => void;
  xtermAdapter?: TerminalMountAdapter;
  browserOps?: BrowserOpsState | null;
  onBrowserConfirmIrreversible?: (
    actionId: string,
    approved: boolean,
  ) => void | Promise<void>;
  onBrowserCaptureScreenshot?: () => void | Promise<void>;
  bots: readonly PersistentBotItem[];
  decisions: readonly NeedsYouDecisionItem[];
  pendingNeedsYouCount: number;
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

export function RightContextDrawer({
  open,
  activeTab,
  platform,
  onSelectTab,
  onClose,
  diffFiles,
  diffAnnotations,
  onSendDiffAnnotations,
  terminalChunks,
  terminalCwdLabel,
  onTerminalInput,
  onTerminalClear,
  xtermAdapter,
  browserOps,
  onBrowserConfirmIrreversible,
  onBrowserCaptureScreenshot,
  bots,
  decisions,
  pendingNeedsYouCount,
  onMarkDecisionRead,
  onInitiateDecisionConfirm,
  onSubmitDecision,
  onSessionRevoked,
  onLookupDecision,
  readOnly,
}: RightContextDrawerProps) {
  if (!open) return null;

  const tabs: Array<{
    id: RightDrawerTab;
    label: string;
    shortcut?: string;
    badge?: number;
    icon: typeof FileDiff;
  }> = [
    {
      id: 'diff',
      label: 'Diff',
      shortcut: formatShortcutLabel('toggle_diff', platform),
      icon: FileDiff,
    },
    {
      id: 'terminal',
      label: '终端',
      shortcut: formatShortcutLabel('toggle_terminal', platform),
      icon: Terminal,
    },
    {
      id: 'browser',
      label: '网页实拍',
      icon: Globe,
    },
    {
      id: 'needs_you',
      label: '待拍板',
      shortcut: formatShortcutLabel('toggle_needs_you', platform),
      badge: pendingNeedsYouCount > 0 ? pendingNeedsYouCount : undefined,
      icon: Inbox,
    },
  ];

  return (
    <aside
      className="p1-right-drawer"
      aria-label="右侧上下文抽屉"
      data-testid="right-context-drawer"
      data-active-tab={activeTab}
    >
      <div className="p1-drawer-tabs" role="tablist" aria-label="右侧抽屉标签页">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isSelected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              className={
                isSelected ? 'p1-btn p1-btn-primary' : 'p1-btn p1-btn-ghost'
              }
              style={{ padding: '4px 7px', fontSize: 11.5 }}
              onClick={() => onSelectTab(tab.id)}
              data-testid={`right-drawer-tab-${tab.id}`}
            >
              <Icon size={12} aria-hidden="true" />
              <span>{tab.label}</span>
              {tab.badge !== undefined && (
                <span className="p1-badge p1-badge-warn">{tab.badge}</span>
              )}
              {tab.shortcut && (
                <span className="p1-kbd" style={{ opacity: isSelected ? 0.9 : 0.75 }}>
                  {tab.shortcut}
                </span>
              )}
            </button>
          );
        })}

        <button
          type="button"
          className="p1-btn p1-btn-ghost"
          style={{ marginLeft: 'auto', padding: 4 }}
          aria-label="收起右侧抽屉"
          onClick={onClose}
          data-testid="right-drawer-close-btn"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div className="p1-drawer-body" role="tabpanel">
        {activeTab === 'diff' && (
          <DiffReviewDrawerTab
            files={diffFiles}
            existingAnnotations={diffAnnotations}
            onSendDiffAnnotations={onSendDiffAnnotations}
          />
        )}
        {activeTab === 'terminal' && (
          <TerminalDrawerTab
            chunks={terminalChunks}
            cwdLabel={terminalCwdLabel}
            onTerminalInput={onTerminalInput}
            onTerminalClear={onTerminalClear}
            xtermAdapter={xtermAdapter}
          />
        )}
        {activeTab === 'browser' && (
          <BrowserOpsDrawerTab
            browserOps={browserOps}
            onConfirmIrreversible={onBrowserConfirmIrreversible}
            onCaptureScreenshot={onBrowserCaptureScreenshot}
          />
        )}
        {activeTab === 'needs_you' && (
          <GlobalNeedsYouQueueTab
            bots={bots}
            decisions={decisions}
            onMarkDecisionRead={onMarkDecisionRead}
            onInitiateDecisionConfirm={onInitiateDecisionConfirm}
            onSubmitDecision={onSubmitDecision}
            onLookupDecision={onLookupDecision}
            readOnly={readOnly}
            onSessionRevoked={onSessionRevoked}
          />
        )}
      </div>
    </aside>
  );
}
