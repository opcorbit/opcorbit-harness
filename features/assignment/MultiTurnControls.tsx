'use client';

import { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  GitBranch,
  History,
  MessageSquareMore,
  PauseCircle,
  RotateCcw,
  Search,
  ShieldAlert,
  Square,
  XCircle,
} from 'lucide-react';
import { Badge, Button, Card, Drawer } from '@/ui/harness';
import {
  buildContextPreviewSummary,
  formatModelPath,
  type AssistantDraftSelection,
  type AssistantMessageTurn,
  type MultiTurnUiState,
} from './model';

export interface MultiTurnControlsProps {
  draft: AssistantDraftSelection;
  messages: AssistantMessageTurn[];
  state: MultiTurnUiState;
  revoked: boolean;
  onToggleCitation: (citationId: string) => void;
  onStartBlankConversation: () => void;
  onPauseForHuman: () => void;
  onReopenPreservingOld: () => void;
  onSelectViewingVersion: (versionNumber: number) => void;
  onSubmitClarifyingAnswer: (
    selectedOptionId: string | null,
    answerText: string,
  ) => void;
  onConvertToWorkItem: () => void;
  onMidTaskAction: (
    action:
      | 'request_stop'
      | 'confirm_stop'
      | 'cancel_optional'
      | 'cancel_group'
      | 'retry_failed_only',
    branchId?: string,
  ) => void;
}

export function MultiTurnControls({
  draft,
  messages,
  state,
  revoked,
  onToggleCitation,
  onStartBlankConversation,
  onPauseForHuman,
  onReopenPreservingOld,
  onSelectViewingVersion,
  onSubmitClarifyingAnswer,
  onConvertToWorkItem,
  onMidTaskAction,
}: MultiTurnControlsProps) {
  const [contextDrawerOpen, setContextDrawerOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const question = state.clarifyingQuestion;

  const contextPreview = buildContextPreviewSummary(
    messages,
    state.citations,
    draft.scopeOpportunityId,
  );

  const matchedHistoryTurns = historyQuery.trim()
    ? messages.filter((m) =>
        m.content.toLowerCase().includes(historyQuery.trim().toLowerCase()),
      )
    : [];

  return (
    <section
      aria-label="多轮会话控制与状态管理"
      data-testid="multiturn-controls"
      style={{ display: 'grid', gap: 12, marginTop: 14, minWidth: 0 }}
    >
      {/* 1. Context Preview + A->B->A Model Switch History + Zero-Call Counter */}
      <Card
        title="上下文透明预览与模型切换轨迹"
        subtitle={`当前会话版本 v${state.threadVersion}`}
      >
        <div
          className="between wrap"
          style={{ gap: 10, marginBottom: 10 }}
          data-testid="multiturn-summary-bar"
        >
          <div className="h wrap" style={{ gap: 6 }}>
            <Badge tone="good">
              <CheckCircle2 size={12} aria-hidden="true" />
              <span>
                预选零外呼：{draft.preSelectOutboundCalls} 次（已切{' '}
                {draft.preSelectionChangeCount} 次）
              </span>
            </Badge>
            <Badge tone="info">
              <span>
                本轮上下文：{contextPreview.includedTurnCount} 条对话 ·{' '}
                {contextPreview.includedCitations.length} 项授权引用 · 约{' '}
                {contextPreview.estimatedTokens} tokens
              </span>
            </Badge>
            <Badge
              tone={
                state.lifecycleStatus === 'waiting_human'
                  ? 'warn'
                  : state.lifecycleStatus === 'stopped_confirmed'
                    ? 'neutral'
                    : 'good'
              }
            >
              <span>
                {state.lifecycleStatus === 'waiting_human'
                  ? '等待人工确认'
                  : state.lifecycleStatus === 'stopped_confirmed'
                    ? '已确认停止'
                    : '对话就绪'}
              </span>
            </Badge>
          </div>

          <div className="h wrap" style={{ gap: 8 }}>
            <Button
              disabled={revoked}
              data-testid="open-context-preview-btn"
              onClick={() => setContextDrawerOpen(true)}
            >
              <Eye size={14} aria-hidden="true" />
              <span>查看本轮上下文</span>
            </Button>
            <Button
              disabled={revoked}
              data-testid="start-blank-conversation-btn"
              onClick={onStartBlankConversation}
            >
              <GitBranch size={14} aria-hidden="true" />
              <span>新开空白会话</span>
            </Button>
          </div>
        </div>

        {/* A -> B -> A Model Switch History Badges */}
        <div
          data-testid="model-switch-history-badges"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 6,
            padding: '10px 12px',
            borderRadius: 10,
            border: '1px solid var(--line)',
            background: 'var(--panel)',
          }}
        >
          <small style={{ marginRight: 4 }}>模型切换轨迹：</small>
          {state.switchHistory.length === 0 ? (
            <Badge tone="neutral">
              <span className="mono">{formatModelPath(draft)}</span>
              <span>（尚未切换）</span>
            </Badge>
          ) : (
            state.switchHistory.map((ev) => (
              <span
                key={ev.switchId}
                data-testid={`switch-badge-${ev.switchId}`}
                className="h"
                style={{ gap: 5 }}
              >
                <Badge tone={ev.sameConnection ? 'info' : 'warn'}>
                  <span className="mono">{ev.fromModelId}</span>
                  <ArrowRight size={11} aria-hidden="true" />
                  <span className="mono">{ev.toModelId}</span>
                  <span>
                    {ev.sameConnection ? '同连接' : '跨模式已再授权'} · 0外呼
                  </span>
                </Badge>
              </span>
            ))
          )}
        </div>

        {/* Wait-for-Human Pause & Reopen Preserving Old Version */}
        <div
          className="between wrap"
          style={{ gap: 8, marginTop: 10 }}
          data-testid="reopen-version-controls"
        >
          <div className="h wrap" style={{ gap: 6 }}>
            <Button
              disabled={revoked}
              data-testid="pause-for-human-btn"
              onClick={onPauseForHuman}
            >
              <PauseCircle size={14} aria-hidden="true" />
              <span>等待人工挂起</span>
            </Button>
            <Button
              variant="primary"
              disabled={revoked}
              data-testid="reopen-preserve-old-btn"
              onClick={onReopenPreservingOld}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>保留旧版本重开</span>
            </Button>
            <Button
              disabled={revoked}
              data-testid="convert-to-workitem-btn"
              onClick={onConvertToWorkItem}
            >
              <span>
                {state.convertedWorkItemId
                  ? `已关联工作项 ${state.convertedWorkItemId}`
                  : '对话转为工作项'}
              </span>
            </Button>
          </div>

          {state.preservedVersions.length > 0 && (
            <div
              className="h wrap"
              style={{ gap: 6 }}
              data-testid="preserved-version-pills"
            >
              <History size={14} aria-hidden="true" />
              {state.preservedVersions.map((snap) => (
                <button
                  key={snap.snapshotId}
                  type="button"
                  className="chip"
                  data-testid={`preserved-version-v${snap.versionNumber}`}
                  onClick={() => onSelectViewingVersion(snap.versionNumber)}
                  style={{
                    cursor: 'pointer',
                    border:
                      state.activeViewingVersion === snap.versionNumber
                        ? '1px solid var(--primary)'
                        : '1px solid var(--line)',
                  }}
                >
                  保留旧版 v{snap.versionNumber}（{snap.turnCount} 条 · 只读）
                </button>
              ))}
            </div>
          )}
        </div>
      </Card>

      {/* 2. Clarifying-Question Reply Widget & History Quick Jump */}
      <Card
        title="助手澄清反问与历史快查"
        subtitle={
          question.status === 'open'
            ? '待您确认 · 仅恢复当前项'
            : '已完成确认'
        }
      >
        <div
          data-testid="clarifying-question-widget"
          style={{ display: 'grid', gap: 10 }}
        >
          <div className="h" style={{ gap: 8, alignItems: 'flex-start' }}>
            <MessageSquareMore
              size={16}
              aria-hidden="true"
              style={{ flex: 'none', marginTop: 2 }}
            />
            <div className="grow">
              <strong style={{ fontSize: 13 }}>
                {question.prompt}
              </strong>
              <div>
                <small>
                  关联工作项：{question.workItemId} ·
                  回复仅写回原等待项，不触发额外计费外呼，不自动提升权限
                </small>
              </div>
            </div>
            <Badge tone={question.status === 'open' ? 'warn' : 'good'}>
              {question.status === 'open' ? '等待回复' : '已答复恢复'}
            </Badge>
          </div>

          <ClarifyingReplyFields
            key={JSON.stringify([
              question.workItemId,
              question.questionId,
              revoked,
            ])}
            question={question}
            revoked={revoked}
            onSubmitClarifyingAnswer={onSubmitClarifyingAnswer}
          />

          {/* Long-session quick search */}
          <div className="rule" style={{ margin: '4px 0' }} />
          <div className="h wrap" style={{ gap: 8 }}>
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              value={historyQuery}
              disabled={revoked}
              data-testid="history-search-input"
              placeholder="检索历史问题、已定结论或待确认项（本地零外呼）..."
              aria-label="检索本会话历史"
              onChange={(e) => setHistoryQuery(e.target.value)}
              style={{
                flex: '1 1 200px',
                minHeight: 38,
                padding: '7px 10px',
                borderRadius: 9,
                border: '1px solid var(--line)',
                background: 'var(--panel)',
                color: 'var(--fg)',
                fontSize: 12.5,
              }}
            />
            {historyQuery.trim() && (
              <Badge tone="info">命中 {matchedHistoryTurns.length} 条</Badge>
            )}
          </div>
        </div>
      </Card>

      {/* 3. Mid-Task Override & Stop Confirmation Bar */}
      <Card
        title="中途停止、分支改派与精准重做"
        subtitle="必需项不可跳过 · 失败支可单独重做"
      >
        <div
          data-testid="midtask-override-bar"
          style={{ display: 'grid', gap: 10 }}
        >
          <div className="h wrap" style={{ gap: 8 }}>
            <Button
              disabled={revoked}
              data-testid="midtask-request-stop-btn"
              onClick={() => onMidTaskAction('request_stop')}
            >
              <Square size={13} aria-hidden="true" />
              <span>请求停止当前生成</span>
            </Button>
            <Button
              disabled={revoked || !state.stopRequested}
              data-testid="midtask-confirm-stop-btn"
              onClick={() => onMidTaskAction('confirm_stop')}
            >
              <CheckCircle2 size={13} aria-hidden="true" />
              <span>确认已停止</span>
            </Button>
            <Button
              disabled={revoked}
              data-testid="midtask-cancel-group-btn"
              onClick={() => onMidTaskAction('cancel_group')}
            >
              <XCircle size={13} aria-hidden="true" />
              <span>取消整组任务</span>
            </Button>
            <Button
              variant="primary"
              disabled={revoked}
              data-testid="midtask-retry-failed-btn"
              onClick={() => onMidTaskAction('retry_failed_only')}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>仅重做失败支</span>
            </Button>
          </div>

          <div style={{ display: 'grid', gap: 6 }}>
            {state.branches.map((branch) => (
              <div
                key={branch.branchId}
                data-testid={`midtask-branch-${branch.branchId}`}
                className="between wrap"
                style={{
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 9,
                  border: '1px solid var(--line)',
                  background: 'var(--panel)',
                }}
              >
                <div className="h wrap" style={{ gap: 6 }}>
                  <strong style={{ fontSize: 12.5 }}>{branch.title}</strong>
                  <Badge tone={branch.requiredForClosure ? 'warn' : 'neutral'}>
                    {branch.requiredForClosure ? '必需检查（不可跳过）' : '可选支'}
                  </Badge>
                  <Badge
                    tone={
                      branch.status === 'completed'
                        ? 'good'
                        : branch.status === 'failed_not_accepted'
                          ? 'bad'
                          : 'info'
                    }
                  >
                    {branch.status === 'completed'
                      ? '已完成可复用'
                      : branch.status === 'failed_not_accepted'
                        ? '未受理失败'
                        : branch.status === 'cancelled'
                          ? '已取消（保留基础稿）'
                          : '执行中'}
                  </Badge>
                </div>

                {!branch.requiredForClosure && branch.status !== 'cancelled' && (
                  <Button
                    disabled={revoked}
                    data-testid={`cancel-optional-${branch.branchId}`}
                    onClick={() =>
                      onMidTaskAction('cancel_optional', branch.branchId)
                    }
                  >
                    放弃此可选支
                  </Button>
                )}
              </div>
            ))}
          </div>

          {state.overrideNotice && (
            <div
              className="notice soft"
              role="status"
              data-testid="midtask-override-notice"
            >
              <ShieldAlert size={15} aria-hidden="true" style={{ flex: 'none' }} />
              <span>{state.overrideNotice}</span>
            </div>
          )}
        </div>
      </Card>

      {/* Context Preview Drawer */}
      <Drawer
        open={contextDrawerOpen}
        title="本轮发送上下文预览（零隐藏泄漏）"
        onClose={() => setContextDrawerOpen(false)}
      >
        <div
          data-testid="context-preview-drawer-body"
          style={{ display: 'grid', gap: 12 }}
        >
          <div className="notice soft">
            <span>
              仅发送以下已勾选且获授权的会话轮次与引用，未授权或跨商机材料已自动剔除；打开本预览不产生任何模型外呼。
            </span>
          </div>

          <div>
            <strong style={{ display: 'block', marginBottom: 6 }}>
              已纳入轮次（{contextPreview.includedTurnCount} 条）
            </strong>
            <small className="mono">
              {contextPreview.includedTurnIds.join(', ') || '空白上下文'}
            </small>
          </div>

          <div>
            <strong style={{ display: 'block', marginBottom: 6 }}>
              本轮授权引用（可移出）
            </strong>
            <div style={{ display: 'grid', gap: 6 }}>
              {state.citations
                .filter(
                  (c) =>
                    c.opportunityId === draft.scopeOpportunityId &&
                    c.authorized &&
                    !c.revoked,
                )
                .map((c) => (
                  <label
                    key={c.citationId}
                    className="between"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: '1px solid var(--line)',
                      cursor: 'pointer',
                      minHeight: 44,
                    }}
                  >
                    <span style={{ fontSize: 12.5 }}>
                      <input
                        type="checkbox"
                        checked={c.included}
                        disabled={revoked}
                        data-testid={`context-citation-toggle-${c.citationId}`}
                        onChange={() => onToggleCitation(c.citationId)}
                        style={{ marginRight: 8 }}
                      />
                      {c.title} (v{c.version})
                    </span>
                    <small className="mono">{c.tokenEstimate}t</small>
                  </label>
                ))}
            </div>
          </div>

          <div>
            <strong style={{ display: 'block', marginBottom: 6 }}>
              已自动排除项（{contextPreview.excludedItems.length} 项）
            </strong>
            {contextPreview.excludedItems.length === 0 ? (
              <small>无排除项</small>
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {contextPreview.excludedItems.map((ex) => (
                  <div
                    key={ex.itemId}
                    className="between wrap"
                    style={{
                      padding: '7px 9px',
                      borderRadius: 8,
                      background: 'var(--panel)',
                      fontSize: 12,
                    }}
                  >
                    <span>{ex.label}</span>
                    <Badge tone="warn">{ex.reasonLabel}</Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Drawer>
    </section>
  );
}

function ClarifyingReplyFields({
  question,
  revoked,
  onSubmitClarifyingAnswer,
}: Pick<MultiTurnControlsProps, 'revoked' | 'onSubmitClarifyingAnswer'> & {
  question: MultiTurnUiState['clarifyingQuestion'];
}) {
  const [preferredOptionId, setPreferredOptionId] = useState<string | null>(null);
  const [freeTextReply, setFreeTextReply] = useState('');
  const preferredOption = question.options.find(
    (option) => option.optionId === preferredOptionId,
  );

  // Forget removed choices so an option that returns cannot reclaim selection.
  if (preferredOptionId !== null && !preferredOption) {
    setPreferredOptionId(null);
  }

  const selectedOptionId = revoked
    ? null
    : (preferredOption ?? question.options[0])?.optionId ?? null;
  const canEdit = !revoked && question.status === 'open';
  const canSubmit =
    canEdit && (selectedOptionId !== null || freeTextReply.trim() !== '');

  return (
    <>
      <div
        className="h wrap"
        style={{ gap: 8 }}
        role="radiogroup"
        aria-label="澄清反问选项"
      >
        {question.options.map((opt) => {
          const checked = selectedOptionId === opt.optionId;
          return (
            <button
              key={opt.optionId}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={!canEdit}
              data-testid={`clarify-option-${opt.optionId}`}
              onClick={() => setPreferredOptionId(opt.optionId)}
              style={{
                flex: '1 1 220px',
                textAlign: 'left',
                padding: '10px 12px',
                borderRadius: 10,
                border: checked
                  ? '1px solid var(--primary)'
                  : '1px solid var(--line)',
                background: checked ? 'var(--current)' : 'var(--bg)',
                color: 'var(--fg)',
                cursor: canEdit ? 'pointer' : 'not-allowed',
                minHeight: 44,
              }}
            >
              <strong style={{ display: 'block', fontSize: 12.5 }}>
                {opt.label}
              </strong>
              <small>{opt.impactSummary}</small>
            </button>
          );
        })}
      </div>

      <div className="h wrap" style={{ gap: 8 }}>
        <input
          type="text"
          value={freeTextReply}
          disabled={!canEdit}
          data-testid="clarify-freetext-input"
          placeholder="补充说明（可选）..."
          aria-label="澄清反问自由补充说明"
          onChange={(e) => setFreeTextReply(e.target.value)}
          style={{
            flex: '1 1 200px',
            minHeight: 40,
            padding: '8px 11px',
            borderRadius: 9,
            border: '1px solid var(--stroke)',
            background: 'var(--bg)',
            color: 'var(--fg)',
            fontSize: 13,
          }}
        />
        <Button
          variant="primary"
          disabled={!canSubmit}
          data-testid="clarify-submit-btn"
          onClick={() => {
            if (!canSubmit) return;
            onSubmitClarifyingAnswer(selectedOptionId, freeTextReply);
            setFreeTextReply('');
          }}
        >
          <span>提交澄清答复（0 外呼）</span>
        </Button>
      </div>
    </>
  );
}
