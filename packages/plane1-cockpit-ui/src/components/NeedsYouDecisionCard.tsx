'use client';

import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Eye,
  ShieldAlert,
} from 'lucide-react';
import {
  isHighRiskDecision,
  isValidPersistenceReceipt,
} from '../adapters/stateGuards';
import type {
  DecisionApprovalState,
  DecisionDoubleConfirmChallenge,
  DecisionPersistenceReceipt,
  DecisionSubmitPayload,
  DecisionSubmitResult,
  NeedsYouDecisionItem,
} from '../types';

type RecordedDecisionState =
  | 'approved_persisted'
  | 'rejected'
  | 'recorded_execution_pending'
  | 'report_adopted'
  | 'report_review_authorized'
  | 'deferred';
type DecisionCardState = DecisionApprovalState;
export type Ip01NeedsYouDecisionItem = NeedsYouDecisionItem;
export type Ip01DecisionUiResult = DecisionSubmitResult;

export interface NeedsYouDecisionCardProps {
  decision: Ip01NeedsYouDecisionItem;
  onMarkDecisionRead?: (decisionId: string) => void | Promise<void>;
  onInitiateDecisionConfirm?: (
    decisionId: string,
  ) => Promise<DecisionDoubleConfirmChallenge>;
  onSubmitDecision: (
    payload: DecisionSubmitPayload,
  ) => Promise<Ip01DecisionUiResult>;
  onLookupDecision?: (decisionId: string) => Promise<Ip01DecisionUiResult>;
  onSessionRevoked?: (reason: string) => void;
  compact?: boolean;
  readOnly?: boolean;
}

const STATE_LABELS: Record<DecisionCardState, string> = {
  read: '已读',
  pending_verify: '提交待核',
  answer_pending: '答复待核',
  approved_persisted: '服务端已落库批准',
  revoked: '撤权失效',
  rejected: '已记录拒绝',
  access_lost: '查看权限已失效',
  recorded_execution_pending: '决定已记录，执行待核',
  report_adopted: '已采纳报告',
  report_review_authorized: '已准入内部复核',
  deferred: '已记录暂缓',
};

function isRecordedState(state: DecisionCardState | null): state is RecordedDecisionState {
  return state === 'approved_persisted' || state === 'rejected' || state === 'recorded_execution_pending' ||
    state === 'report_adopted' || state === 'report_review_authorized' || state === 'deferred';
}

function requiresExecutionApproval(options: string[]): boolean {
  return !options.some((id) => id === 'reject' || id === 'adopt_report' || id === 'review_report' || id === 'defer');
}

const RISK_LABELS = {
  low: '低风险',
  medium: '中风险',
  high: '高危动作',
  critical: '关键高危',
} as const;

export function NeedsYouDecisionCard(props: NeedsYouDecisionCardProps) {
  return <DecisionCardContent key={props.decision.id} {...props} />;
}

function DecisionCardContent({
  decision,
  onMarkDecisionRead,
  onInitiateDecisionConfirm,
  onSubmitDecision,
  onLookupDecision,
  onSessionRevoked,
  compact = false,
  readOnly = false,
}: NeedsYouDecisionCardProps) {
  const highRisk = isHighRiskDecision(decision.riskLevel);
  const [markingRead, setMarkingRead] = useState(false);
  const [localRead, setLocalRead] = useState<boolean>(Boolean(decision.isRead));
  const [initiatingConfirm, setInitiatingConfirm] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [challenge, setChallenge] =
    useState<DecisionDoubleConfirmChallenge | null>(null);
  const [confirmPhraseInput, setConfirmPhraseInput] = useState('');

  const [selectedIds, setSelectedIds] = useState<string[]>(
    () => decision.selectedOptionIds ?? [],
  );
  const [rationale, setRationale] = useState<string>(decision.note ?? '');
  const [stage1ConfirmedAt, setStage1ConfirmedAt] = useState<string | null>(
    null,
  );
  const [localState, setLocalState] = useState<DecisionCardState | null>(
    null,
  );
  const [localReceipt, setLocalReceipt] =
    useState<DecisionPersistenceReceipt | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localRevokedReason, setLocalRevokedReason] = useState<string | null>(
    null,
  );
  const [localExecutionRevoked, setLocalExecutionRevoked] = useState(false);

  useEffect(() => {
    if (decision.isRead) {
      setLocalRead(true);
    }
  }, [decision.isRead]);

  const accessLost = decision.state === 'access_lost' || localState === 'access_lost';
  const authorityRevoked = decision.state === 'revoked' || decision.executionPermission === 'revoked';
  const receiptFromProps = isValidPersistenceReceipt(decision.receipt) ? decision.receipt : null;
  const authoritativeState = isRecordedState(decision.state) || decision.state === 'revoked';
  const rawState = accessLost ? 'access_lost'
    : decision.state === 'revoked' || localState === 'revoked' ? 'revoked'
      : authoritativeState ? decision.state : localState ?? decision.state;
  const effectiveReceipt = accessLost ? null
    : authoritativeState ? receiptFromProps ?? (decision.state === localState ? localReceipt : null)
      : localReceipt;
  const visualState = isRecordedState(rawState) && !effectiveReceipt ? 'answer_pending' : rawState;
  const isRevoked = visualState === 'revoked' || authorityRevoked || localExecutionRevoked;
  const isPending = visualState === 'pending_verify' || visualState === 'answer_pending';
  const isRecorded = isRecordedState(visualState);
  const controlsDisabled = readOnly || accessLost || isRevoked || isPending || isRecorded;
  const receiptTone = visualState === 'approved_persisted' && !isRevoked ? 'approved' : 'read';

  const revokedReasonText =
    localRevokedReason ||
    decision.revokedReason ||
    '当前决定的执行许可已收回，提交操作已锁定。';

  const applyResponse = (response: Ip01DecisionUiResult) => {
    setLocalReceipt(null);
    setLocalError(null);
    if (response?.ok && isRecordedState(response.state) &&
        isValidPersistenceReceipt(response.receipt) &&
        (response.httpStatus === undefined || (response.httpStatus >= 200 && response.httpStatus < 300))) {
      setLocalState(response.state);
      setLocalReceipt(response.receipt);
      setLocalExecutionRevoked('executionPermission' in response && response.executionPermission === 'revoked');
      return;
    }
    if (response && !response.ok) {
      const { code, httpStatus, message } = response;
      if (code === 'ACCESS_LOST' || code === 'UNAUTHENTICATED_CLEAR_SCREEN' || httpStatus === 401) {
        setLocalState('access_lost');
        if (code === 'UNAUTHENTICATED_CLEAR_SCREEN' || httpStatus === 401) onSessionRevoked?.(message);
        return;
      }
      if (code === 'DECISION_REVOKED' || code === 'CONTROL_EPOCH_STALE' ||
          code === 'STALE_CONTROL_EPOCH' || code === 'REVOKED' ||
          (response.revoked === true && code !== 'STALE_POLICY_EPOCH')) {
        setLocalState('revoked');
        setLocalRevokedReason(response.revokedReason ?? message);
        if (code === 'CONTROL_EPOCH_STALE' || httpStatus === 401) onSessionRevoked?.(message);
        return;
      }
      if (code === 'DECISION_PERMISSION_DENIED' || code === 'DOUBLE_CONFIRM_REQUIRED' ||
          code === 'CONFLICT_PARAMS_OR_INVALIDATED') {
        setLocalState('read');
        setLocalError(message);
        return;
      }
    }
    setLocalState('answer_pending');
    setLocalError('暂未取得可核对的答复，请查询原决定。');
  };

  const lookupOriginal = async () => {
    if (!onLookupDecision || lookingUp || visualState !== 'answer_pending' || isRevoked) return;
    setLookingUp(true);
    try {
      applyResponse(await onLookupDecision(decision.id));
    } catch {
      setLocalError('暂未取得可核对的答复，请稍后查询原决定。');
    } finally {
      setLookingUp(false);
    }
  };

  const toggleOption = (optionId: string) => {
    if (controlsDisabled) return;
    setLocalError(null);
    setStage1ConfirmedAt(null);

    if (decision.mode === 'single') {
      setSelectedIds([optionId]);
      return;
    }

    setSelectedIds((prev) =>
      prev.includes(optionId)
        ? prev.filter((id) => id !== optionId)
        : [...prev, optionId],
    );
  };

  const handleEnterStage2 = async () => {
    if (controlsDisabled || selectedIds.length === 0 || initiatingConfirm) return;
    setLocalError(null);
    setConfirmPhraseInput('');

    const needsServerChallenge =
      Boolean(onInitiateDecisionConfirm) &&
      (decision.requiresDoubleConfirm === true || highRisk) &&
      requiresExecutionApproval(selectedIds);

    if (needsServerChallenge && onInitiateDecisionConfirm) {
      setInitiatingConfirm(true);
      try {
        const issued = await onInitiateDecisionConfirm(decision.id);
        setChallenge(issued);
        setStage1ConfirmedAt(issued.firstConfirmedAt ?? new Date().toISOString());
      } catch (err) {
        setLocalError(
          err instanceof Error && err.message
            ? `无法发起服务端二次确认挑战：${err.message}`
            : '无法发起服务端二次确认挑战。',
        );
      } finally {
        setInitiatingConfirm(false);
      }
      return;
    }

    setChallenge(null);
    setStage1ConfirmedAt(new Date().toISOString());
  };

  const requiresPhraseMatch = Boolean(
    challenge?.requiresDoubleConfirm &&
      challenge.challengeToken &&
      challenge.expectedConfirmPhrase &&
      requiresExecutionApproval(selectedIds),
  );

  const handleConfirmSubmit = async () => {
    if (controlsDisabled || selectedIds.length === 0 || !stage1ConfirmedAt) {
      return;
    }
    if (
      requiresPhraseMatch &&
      confirmPhraseInput.trim() !== challenge?.expectedConfirmPhrase
    ) {
      setLocalError(
        `请准确输入确认短语「${challenge?.expectedConfirmPhrase ?? ''}」后再提交。`,
      );
      return;
    }

    const stage1Ms = Date.parse(stage1ConfirmedAt);
    const stage2Ms = Math.max(Date.now(), Number.isFinite(stage1Ms) ? stage1Ms + 1 : Date.now());
    const confirmedStage2At = new Date(stage2Ms).toISOString();

    setLocalError(null);
    setLocalState('pending_verify');
    setLocalReceipt(null);

    const payload: DecisionSubmitPayload = {
      decisionId: decision.id,
      botId: decision.botId,
      selectedOptionIds: [...selectedIds],
      rationale: rationale.trim() ? rationale.trim() : undefined,
      confirmedStage1At: stage1ConfirmedAt,
      confirmedStage2At,
      expectedVersion: challenge?.version ?? decision.version,
      expectedPolicyEpoch: challenge?.policyEpoch ?? decision.policyEpoch,
      ...(requiresPhraseMatch && challenge?.challengeToken
        ? {
            doubleConfirm: {
              firstConfirmToken: challenge.challengeToken,
              secondConfirmPhrase: confirmPhraseInput.trim(),
            },
          }
        : {}),
    };

    try {
      applyResponse(await onSubmitDecision(payload));
    } catch {
      setLocalState('answer_pending');
      setLocalError('答复暂未收到，请查询原决定。');
    } finally {
      setStage1ConfirmedAt(null);
    }
  };

  const selectedLabels = decision.options
    .filter((opt) => selectedIds.includes(opt.id))
    .map((opt) => opt.label);

  const renderStateIcon = () => {
    switch (visualState) {
      case 'read':
        return <Eye size={12} aria-hidden="true" />;
      case 'pending_verify':
      case 'answer_pending':
      case 'recorded_execution_pending':
        return <Clock size={12} aria-hidden="true" />;
      case 'approved_persisted':
      case 'report_adopted':
      case 'report_review_authorized':
      case 'deferred':
        return <CheckCircle2 size={12} aria-hidden="true" />;
      case 'rejected':
      case 'revoked':
        return <Ban size={12} aria-hidden="true" />;
    }
  };

  if (accessLost) {
    return (
      <article className="p1-decision-card" data-decision-state="access_lost">
        <p role="status" style={{ margin: 0 }}>{STATE_LABELS.access_lost}</p>
      </article>
    );
  }

  return (
    <article
      className="p1-decision-card"
      data-testid={`decision-card-${decision.id}`}
      data-decision-state={visualState}
      data-risk-level={decision.riskLevel}
      aria-label={`待拍板决策：${decision.title}`}
      style={{ minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <div className="p1-between" style={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
          <div className="p1-row" style={{ flexWrap: 'wrap' }}>
            <span className="p1-badge">{decision.botName}</span>
            <span
              className={
                highRisk ? 'p1-badge p1-badge-danger' : 'p1-badge'
              }
            >
              {RISK_LABELS[decision.riskLevel]}
            </span>
            <span className="p1-badge">
              {decision.mode === 'multi' ? '多选' : '单选'}
            </span>
            {decision.targetLabel && (
              <span className="p1-mono p1-muted">{decision.targetLabel}</span>
            )}
          </div>
          <h3 style={{ margin: 0, fontSize: compact ? 13 : 14, fontWeight: 600 }}>
            {decision.title}
          </h3>
        </div>

        <span
          className="p1-state-badge"
          data-testid={`decision-state-badge-${decision.id}`}
          data-decision-state={visualState}
          role="status"
          aria-live="polite"
          style={{ minWidth: 0, maxWidth: '100%' }}
        >
          {renderStateIcon()}
          <span>{STATE_LABELS[visualState]}</span>
        </span>
      </div>

      <p style={{ margin: 0, color: 'var(--p1-sub-fg)' }}>{decision.summary}</p>

      {highRisk && !isRecorded && !isRevoked && (
        <div
          className="p1-row"
          data-testid={`high-risk-notice-${decision.id}`}
          style={{
            padding: '6px 8px',
            borderRadius: 5,
            border: '1px solid var(--p1-revoked-border)',
            background: 'var(--p1-revoked-bg)',
            color: 'var(--p1-revoked-fg)',
            fontSize: 11.5,
          }}
        >
          <ShieldAlert size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>高危动作已隐藏默认推荐选项，请人工核对影响范围后进行两段确认提交。</span>
        </div>
      )}

      <div
        role={decision.mode === 'single' ? 'radiogroup' : 'group'}
        aria-label={`${decision.title} 选项`}
        style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
      >
        {decision.options.map((option) => {
          const checked = selectedIds.includes(option.id);
          // Strict rule: NEVER display recommendation tag on high/critical risk cards
          const showRecommendation = !highRisk && option.recommended === true;

          return (
            <label
              key={option.id}
              className="p1-option-row"
              data-selected={checked ? 'true' : 'false'}
              data-disabled={controlsDisabled ? 'true' : 'false'}
            >
              <input
                type={decision.mode === 'single' ? 'radio' : 'checkbox'}
                name={`decision-${decision.id}`}
                value={option.id}
                checked={checked}
                disabled={controlsDisabled}
                onChange={() => toggleOption(option.id)}
                style={{ marginTop: 2 }}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="p1-row" style={{ flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 500 }}>{option.label}</span>
                  {showRecommendation && (
                    <span
                      className="p1-badge"
                      data-testid={`option-recommended-${option.id}`}
                    >
                      默认推荐
                    </span>
                  )}
                  {option.destructive && (
                    <span className="p1-badge p1-badge-danger">不可逆</span>
                  )}
                </div>
                {option.description && (
                  <div className="p1-muted" style={{ marginTop: 2 }}>
                    {option.description}
                  </div>
                )}
              </div>
            </label>
          );
        })}
      </div>

      {!isRecorded && !isRevoked && (
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span className="p1-muted">审批备注（可选，随落库审计一并留痕）</span>
          <input
            type="text"
            className="p1-input"
            disabled={controlsDisabled}
            placeholder="填写核验依据或限制条件…"
            value={rationale}
            onChange={(e) => setRationale(e.target.value)}
          />
        </label>
      )}

      {isRevoked && (
        <div
          role="alert"
          data-testid={`decision-revoked-alert-${decision.id}`}
          style={{
            padding: '7px 9px',
            borderRadius: 5,
            border: '1px solid var(--p1-revoked-border)',
            background: 'var(--p1-revoked-bg)',
            color: 'var(--p1-revoked-fg)',
            fontSize: 12,
          }}
        >
          <strong>执行许可已收回</strong>
          <div>{revokedReasonText}</div>
        </div>
      )}

      {localError && !isRevoked && !isRecorded && (
        <div
          role="alert"
          data-testid={`decision-error-alert-${decision.id}`}
          className="p1-row"
          style={{
            padding: '7px 9px',
            borderRadius: 5,
            border: '1px solid var(--p1-pending-border)',
            background: 'var(--p1-pending-bg)',
            color: 'var(--p1-pending-fg)',
            fontSize: 12,
            alignItems: 'flex-start',
          }}
        >
          <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{localError}</span>
        </div>
      )}

      {visualState === 'answer_pending' && onLookupDecision && !isRevoked && (
        <button
          type="button"
          className="p1-btn"
          disabled={lookingUp}
          onClick={() => { void lookupOriginal(); }}
        >
          {lookingUp ? '查询中…' : '查询原决定'}
        </button>
      )}

      {(isRecorded || isRevoked) && effectiveReceipt && (
        <div
          data-testid={`decision-receipt-${decision.id}`}
          style={{
            padding: '7px 9px',
            borderRadius: 5,
            border: `1px solid var(--p1-${receiptTone}-border)`,
            background: `var(--p1-${receiptTone}-bg)`,
            color: `var(--p1-${receiptTone}-fg)`,
            fontSize: 12,
          }}
        >
          <div>
            <strong>服务端持久化回执：</strong>
            <span className="p1-mono">{effectiveReceipt.receiptId}</span>
          </div>
          <div style={{ marginTop: 2, opacity: 0.9 }}>
            落库时间：{effectiveReceipt.persistedAt}
            {typeof effectiveReceipt.controlEpoch === 'number'
              ? ` · ControlEpoch ${effectiveReceipt.controlEpoch}`
              : ''}
          </div>
        </div>
      )}

      {/* Stage 1 & Stage 2 Confirmation Controls */}
      {!isRecorded && !isRevoked && visualState !== 'answer_pending' && (
        <div>
          {stage1ConfirmedAt === null ? (
            <div className="p1-between" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="p1-muted">
                确认所选答复后，凭服务端回执核对原决定。
              </span>
              <div className="p1-row" style={{ flexWrap: 'wrap' }}>
                {onMarkDecisionRead && (
                  <button
                    type="button"
                    className="p1-btn"
                    disabled={markingRead || localRead || isPending}
                    onClick={() => {
                      setMarkingRead(true);
                      void Promise.resolve(onMarkDecisionRead(decision.id))
                        .then(() => {
                          setLocalRead(true);
                        })
                        .finally(() => {
                          setMarkingRead(false);
                        });
                    }}
                    data-testid={`decision-mark-read-btn-${decision.id}`}
                  >
                    {localRead ? '已标为已读（未批准）' : markingRead ? '标记中…' : '标为已读'}
                  </button>
                )}
                <button
                  type="button"
                  className="p1-btn p1-btn-primary"
                  disabled={
                    controlsDisabled ||
                    selectedIds.length === 0 ||
                    initiatingConfirm
                  }
                  onClick={() => {
                    void handleEnterStage2();
                  }}
                  data-testid={`decision-stage1-btn-${decision.id}`}
                >
                  {isPending
                    ? '服务端核验中…'
                    : initiatingConfirm
                      ? '获取挑战中…'
                      : '进入二次确认'}
                </button>
              </div>
            </div>
          ) : (
            <div
              data-testid={`decision-stage2-panel-${decision.id}`}
              style={{
                padding: '8px 10px',
                borderRadius: 5,
                border: '1px solid var(--p1-border-strong)',
                background: 'var(--p1-muted-bg)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ fontSize: 12 }}>
                <strong>二次确认：</strong>
                即将提交选项「{selectedLabels.join(' / ')}」至服务端持久化落库。
              </div>
              {requiresPhraseMatch && challenge?.expectedConfirmPhrase && (
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span style={{ fontSize: 11.5 }}>
                    高危不可逆操作须手动输入确认短语：
                    <code
                      className="p1-mono"
                      data-testid={`decision-expected-phrase-${decision.id}`}
                    >
                      {challenge.expectedConfirmPhrase}
                    </code>
                  </span>
                  <input
                    type="text"
                    className="p1-input p1-mono"
                    placeholder={challenge.expectedConfirmPhrase}
                    value={confirmPhraseInput}
                    disabled={isPending}
                    onChange={(e) => setConfirmPhraseInput(e.target.value)}
                    data-testid={`decision-confirm-phrase-input-${decision.id}`}
                  />
                </label>
              )}
              <div className="p1-row" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="p1-btn"
                  disabled={isPending}
                  onClick={() => {
                    setStage1ConfirmedAt(null);
                    setChallenge(null);
                    setConfirmPhraseInput('');
                  }}
                >
                  返回修改
                </button>
                <button
                  type="button"
                  className={
                    highRisk ? 'p1-btn p1-btn-danger' : 'p1-btn p1-btn-primary'
                  }
                  disabled={
                    isPending ||
                    (requiresPhraseMatch &&
                      confirmPhraseInput.trim() !==
                        challenge?.expectedConfirmPhrase)
                  }
                  onClick={() => {
                    void handleConfirmSubmit();
                  }}
                  data-testid={`decision-stage2-submit-${decision.id}`}
                >
                  {isPending ? '提交待核…' : '确认提交至服务端'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </article>
  );
}
