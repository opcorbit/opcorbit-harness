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
  evaluateDecisionSubmitResult,
  isHighRiskDecision,
  resolveDecisionVisualState,
} from '../adapters/stateGuards';
import type {
  DecisionApprovalState,
  DecisionDoubleConfirmChallenge,
  DecisionPersistenceReceipt,
  DecisionSubmitPayload,
  DecisionSubmitResult,
  NeedsYouDecisionItem,
} from '../types';

export interface NeedsYouDecisionCardProps {
  decision: NeedsYouDecisionItem;
  onMarkDecisionRead?: (decisionId: string) => void | Promise<void>;
  onInitiateDecisionConfirm?: (
    decisionId: string,
  ) => Promise<DecisionDoubleConfirmChallenge>;
  onSubmitDecision: (
    payload: DecisionSubmitPayload,
  ) => Promise<DecisionSubmitResult>;
  onSessionRevoked?: (reason: string) => void;
  compact?: boolean;
}

const STATE_LABELS: Record<DecisionApprovalState, string> = {
  read: '已读',
  pending_verify: '提交待核',
  approved_persisted: '服务端已落库批准',
  revoked: '撤权失效',
};

const RISK_LABELS = {
  low: '低风险',
  medium: '中风险',
  high: '高危动作',
  critical: '关键高危',
} as const;

export function NeedsYouDecisionCard({
  decision,
  onMarkDecisionRead,
  onInitiateDecisionConfirm,
  onSubmitDecision,
  onSessionRevoked,
  compact = false,
}: NeedsYouDecisionCardProps) {
  const highRisk = isHighRiskDecision(decision.riskLevel);
  const [markingRead, setMarkingRead] = useState(false);
  const [localRead, setLocalRead] = useState<boolean>(Boolean(decision.isRead));
  const [initiatingConfirm, setInitiatingConfirm] = useState(false);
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
  const [localState, setLocalState] = useState<DecisionApprovalState | null>(
    null,
  );
  const [localReceipt, setLocalReceipt] =
    useState<DecisionPersistenceReceipt | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localRevokedReason, setLocalRevokedReason] = useState<string | null>(
    null,
  );

  // Sync cleanly when authoritative props change (e.g., server revocation or new decision)
  useEffect(() => {
    setSelectedIds(decision.selectedOptionIds ?? []);
    setRationale(decision.note ?? '');
    setStage1ConfirmedAt(null);
    setChallenge(null);
    setConfirmPhraseInput('');
    setLocalState(null);
    setLocalReceipt(null);
    setLocalError(null);
    setLocalRevokedReason(null);
    setLocalRead(Boolean(decision.isRead));
  }, [decision.id]);

  useEffect(() => {
    if (decision.isRead) {
      setLocalRead(true);
    }
  }, [decision.isRead]);

  useEffect(() => {
    if (decision.state === 'revoked') {
      setStage1ConfirmedAt(null);
      setLocalState('revoked');
      setLocalReceipt(null);
    } else if (decision.state === 'approved_persisted' && decision.receipt) {
      setLocalState('approved_persisted');
      setLocalReceipt(decision.receipt);
      setLocalError(null);
    }
  }, [decision.state, decision.receipt]);

  const rawState: DecisionApprovalState =
    decision.state === 'revoked' ? 'revoked' : (localState ?? decision.state);
  const effectiveReceipt =
    rawState === 'revoked' ? null : (localReceipt ?? decision.receipt ?? null);
  const visualState = resolveDecisionVisualState(rawState, effectiveReceipt);

  const isRevoked = visualState === 'revoked';
  const isPending = visualState === 'pending_verify';
  const isApproved = visualState === 'approved_persisted';
  const controlsDisabled = isRevoked || isPending || isApproved;

  const revokedReasonText =
    localRevokedReason ||
    decision.revokedReason ||
    '当前审批项已随会话或控制纪元撤权失效，所有提交操作已锁定。';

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
      !selectedIds.includes('reject');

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
      !selectedIds.includes('reject'),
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
      const response = await onSubmitDecision(payload);
      const evaluated = evaluateDecisionSubmitResult(response);

      setLocalState(evaluated.nextState);
      setLocalReceipt(evaluated.receipt);
      setLocalError(evaluated.errorMessage);
      setLocalRevokedReason(evaluated.revokedReason);
      setStage1ConfirmedAt(null);

      if (evaluated.shouldNotifyRevocation && evaluated.revokedReason) {
        onSessionRevoked?.(evaluated.revokedReason);
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? `网络或请求失败（未落库，严禁标记已批准）：${err.message}`
          : '网络断开或服务端无响应，审批未落库（状态保持已读未批准）。';
      setLocalState('read');
      setLocalReceipt(null);
      setLocalError(message);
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
        return <Clock size={12} aria-hidden="true" />;
      case 'approved_persisted':
        return <CheckCircle2 size={12} aria-hidden="true" />;
      case 'revoked':
        return <Ban size={12} aria-hidden="true" />;
    }
  };

  return (
    <article
      className="p1-decision-card"
      data-testid={`decision-card-${decision.id}`}
      data-decision-state={visualState}
      data-risk-level={decision.riskLevel}
      aria-label={`待拍板决策：${decision.title}`}
    >
      <div className="p1-between" style={{ alignItems: 'flex-start' }}>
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
        >
          {renderStateIcon()}
          <span>{STATE_LABELS[visualState]}</span>
        </span>
      </div>

      <p style={{ margin: 0, color: 'var(--p1-sub-fg)' }}>{decision.summary}</p>

      {highRisk && !isApproved && !isRevoked && (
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

      {!isApproved && (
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
          <strong>撤权失效：</strong>
          {revokedReasonText}
        </div>
      )}

      {localError && !isRevoked && (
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

      {isApproved && effectiveReceipt && (
        <div
          data-testid={`decision-receipt-${decision.id}`}
          style={{
            padding: '7px 9px',
            borderRadius: 5,
            border: '1px solid var(--p1-approved-border)',
            background: 'var(--p1-approved-bg)',
            color: 'var(--p1-approved-fg)',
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
      {!isApproved && !isRevoked && (
        <div>
          {stage1ConfirmedAt === null ? (
            <div className="p1-between" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="p1-muted">
                当前状态为「{STATE_LABELS[visualState]}」，须经两段确认并收到服务端落库回执后才会变绿生效。
              </span>
              <div className="p1-row">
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
              <div className="p1-row" style={{ justifyContent: 'flex-end' }}>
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
