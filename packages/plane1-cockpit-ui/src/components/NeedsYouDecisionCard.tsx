'use client';

import { useEffect, useRef, useState } from 'react';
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
  DecisionExecutionPermission,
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

export interface Wb30DecisionSubmitPayload extends DecisionSubmitPayload {
  operationId?: string;
}

export interface DecisionPendingOperationHandle {
  operationId: string;
  decisionId: string;
  botId: string;
  expectedVersion?: number;
  expectedPolicyEpoch?: number;
  selectedOptionIds: string[];
  submittedAt: string;
}

export interface DecisionReconcileRequest {
  decisionId: string;
  operationId: string;
  botId: string;
  expectedVersion?: number;
  expectedPolicyEpoch?: number;
  selectedOptionIds: readonly string[];
}

export type DecisionOperationReconcileResult =
  | {
      status: 'committed';
      operationId: string;
      decisionId: string;
      decisionVersion?: number;
      selectedOptionIds?: readonly string[];
      state?: RecordedDecisionState;
      executionPermission?: DecisionExecutionPermission;
      receipt: DecisionPersistenceReceipt;
    }
  | {
      status: 'rejected';
      operationId: string;
      decisionId: string;
      decisionVersion?: number;
      currentDecisionVersion?: number;
      decisionStillAnswerable: boolean;
      versionChanged: boolean;
      canResetChallengeAndReconfirm?: boolean;
      reason: string;
      retryable?: boolean;
    }
  | {
      status: 'pending' | 'unknown';
      operationId: string;
      decisionId: string;
      currentDecisionVersion?: number;
      versionChanged?: boolean;
      keepLocked?: true;
      reason?: string;
    }
  | {
      status: 'revoked';
      operationId: string;
      decisionId: string;
      reason: string;
    }
  | {
      status: 'access_lost';
      operationId: string;
      decisionId: string;
      reason?: string;
    };

export interface NeedsYouDecisionCardProps {
  decision: Ip01NeedsYouDecisionItem;
  /** Optional actor identity scoping module-level pending handles (prevents A->B->A ghost drafts). */
  actorId?: string;
  onMarkDecisionRead?: (decisionId: string) => void | Promise<void>;
  onInitiateDecisionConfirm?: (
    decisionId: string,
  ) => Promise<DecisionDoubleConfirmChallenge>;
  onSubmitDecision: (
    payload: Wb30DecisionSubmitPayload,
  ) => Promise<Ip01DecisionUiResult>;
  onLookupDecision?: (decisionId: string) => Promise<Ip01DecisionUiResult>;
  /**
   * Optional WB30 A2 reconciliation callback backed by `GET /operations/:id` + original decision.
   * A bare 409 `DECISION_RECEIPT_UNVERIFIED` NEVER unlocks `answer_pending` on its own;
   * only a verified terminal `committed` or `rejected` response from this callback may settle it.
   */
  onReconcileDecisionOperation?: (
    request: DecisionReconcileRequest,
  ) => Promise<DecisionOperationReconcileResult>;
  /** Optional host callback invoked when reconciliation reveals the card version changed. */
  onRefreshDecision?: (decisionId: string) => void | Promise<void>;
  /** Optional host-managed initial handle / observer for pending operation persistence. */
  initialPendingOperation?: DecisionPendingOperationHandle | null;
  onPendingOperationChange?: (
    decisionId: string,
    handle: DecisionPendingOperationHandle | null,
  ) => void;
  /** Optional verbatim notice (e.g. 54-char BYOS self-use banner) forwarded in submit payload. */
  displayedNotice?: string;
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

function requiresExecutionApproval(options: readonly string[]): boolean {
  return !options.some((id) => id === 'reject' || id === 'adopt_report' || id === 'review_report' || id === 'defer');
}

function inferCommittedStateFromOptions(options: readonly string[]): RecordedDecisionState {
  if (options.includes('reject')) return 'rejected';
  if (options.includes('adopt_report')) return 'report_adopted';
  if (options.includes('review_report')) return 'report_review_authorized';
  if (options.includes('defer')) return 'deferred';
  return 'approved_persisted';
}

const RISK_LABELS = {
  low: '低风险',
  medium: '中风险',
  high: '高危动作',
  critical: '关键高危',
} as const;

// ---------------------------------------------------------------------------
// Pending Operation Handle Registry (survives cancel / unmount / remount)
// ---------------------------------------------------------------------------

const pendingDecisionOperationHandles = new Map<
  string,
  DecisionPendingOperationHandle
>();
let decisionOperationSequence = 0;

function pendingHandleKey(
  botId: string,
  decisionId: string,
  actorId = 'anonymous',
): string {
  const normalizedActor = actorId.trim() || 'anonymous';
  return `${normalizedActor}\u0000${botId}\u0000${decisionId}`;
}

function mintStableDecisionOperationId(
  decisionId: string,
  expectedVersion: number | undefined,
  expectedPolicyEpoch: number | undefined,
  selectedOptionIds: readonly string[],
): string {
  decisionOperationSequence += 1;
  const safeDec = decisionId.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 40);
  const ver = typeof expectedVersion === 'number' ? expectedVersion : 0;
  const epoch = typeof expectedPolicyEpoch === 'number' ? expectedPolicyEpoch : 0;
  const optSig = [...selectedOptionIds]
    .sort()
    .join('-')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 24);
  return `decop_${safeDec}_v${ver}_e${epoch}_${optSig || 'opt'}_${Date.now()}_${decisionOperationSequence}`.slice(
    0,
    128,
  );
}

/** Clears cached pending handles (used on session revocation or test teardown). */
export function clearAllPendingDecisionOperationHandles(): void {
  pendingDecisionOperationHandles.clear();
}

export function getPendingDecisionOperationHandle(
  botId: string,
  decisionId: string,
  actorId = 'anonymous',
): DecisionPendingOperationHandle | null {
  return (
    pendingDecisionOperationHandles.get(pendingHandleKey(botId, decisionId, actorId)) ??
    null
  );
}

export function NeedsYouDecisionCard(props: NeedsYouDecisionCardProps) {
  return (
    <DecisionCardContent
      key={`${props.actorId ?? 'anonymous'}\u0000${props.decision.id}`}
      {...props}
    />
  );
}

function DecisionCardContent({
  decision,
  actorId = 'anonymous',
  onMarkDecisionRead,
  onInitiateDecisionConfirm,
  onSubmitDecision,
  onLookupDecision,
  onReconcileDecisionOperation,
  onRefreshDecision,
  initialPendingOperation,
  onPendingOperationChange,
  displayedNotice,
  onSessionRevoked,
  compact = false,
  readOnly = false,
}: NeedsYouDecisionCardProps) {
  const highRisk = isHighRiskDecision(decision.riskLevel);
  const handleKey = pendingHandleKey(decision.botId, decision.id, actorId);

  const authoritativeFromInitialProps =
    decision.state === 'access_lost' ||
    decision.state === 'revoked' ||
    decision.executionPermission === 'revoked' ||
    (isRecordedState(decision.state) && isValidPersistenceReceipt(decision.receipt));

  const [pendingOperation, setPendingOperation] =
    useState<DecisionPendingOperationHandle | null>(() => {
      if (authoritativeFromInitialProps) {
        pendingDecisionOperationHandles.delete(handleKey);
        return null;
      }
      const restored =
        initialPendingOperation ??
        pendingDecisionOperationHandles.get(handleKey) ??
        null;
      if (
        restored &&
        restored.decisionId === decision.id &&
        restored.botId === decision.botId
      ) {
        pendingDecisionOperationHandles.set(handleKey, restored);
        return restored;
      }
      return null;
    });

  const [markingRead, setMarkingRead] = useState(false);
  const [localRead, setLocalRead] = useState<boolean>(Boolean(decision.isRead));
  const [initiatingConfirm, setInitiatingConfirm] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [challenge, setChallenge] =
    useState<DecisionDoubleConfirmChallenge | null>(null);
  const [confirmPhraseInput, setConfirmPhraseInput] = useState('');

  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    if (!authoritativeFromInitialProps && pendingOperation?.selectedOptionIds.length) {
      return [...pendingOperation.selectedOptionIds];
    }
    return decision.selectedOptionIds ?? [];
  });
  const [rationale, setRationale] = useState<string>(decision.note ?? '');
  const [stage1ConfirmedAt, setStage1ConfirmedAt] = useState<string | null>(
    null,
  );
  const [localState, setLocalState] = useState<DecisionCardState | null>(() =>
    !authoritativeFromInitialProps && pendingOperation ? 'answer_pending' : null,
  );
  const [localReceipt, setLocalReceipt] =
    useState<DecisionPersistenceReceipt | null>(null);
  const [localError, setLocalError] = useState<string | null>(() =>
    !authoritativeFromInitialProps && pendingOperation
      ? '存在未核实终态的提交，请先查询原决定核对，禁止重复提交。'
      : null,
  );
  const [localRevokedReason, setLocalRevokedReason] = useState<string | null>(
    null,
  );
  const [localExecutionRevoked, setLocalExecutionRevoked] = useState(false);

  const prevVersionRef = useRef<number | undefined>(decision.version);

  const persistPendingHandle = (next: DecisionPendingOperationHandle | null) => {
    if (next) {
      pendingDecisionOperationHandles.set(handleKey, next);
    } else {
      pendingDecisionOperationHandles.delete(handleKey);
    }
    setPendingOperation(next);
    onPendingOperationChange?.(decision.id, next);
  };

  const resetChallengeState = () => {
    setChallenge(null);
    setStage1ConfirmedAt(null);
    setConfirmPhraseInput('');
  };

  useEffect(() => {
    if (decision.isRead) {
      setLocalRead(true);
    }
  }, [decision.isRead]);

  // Clear cached pending handles whenever authoritative props settle or revoke the card.
  useEffect(() => {
    const settledByProps =
      decision.state === 'access_lost' ||
      decision.state === 'revoked' ||
      decision.executionPermission === 'revoked' ||
      (isRecordedState(decision.state) && isValidPersistenceReceipt(decision.receipt));
    if (settledByProps && pendingOperation) {
      pendingDecisionOperationHandles.delete(handleKey);
      setPendingOperation(null);
      onPendingOperationChange?.(decision.id, null);
    }
  }, [
    decision.executionPermission,
    decision.id,
    decision.receipt,
    decision.state,
    handleKey,
    onPendingOperationChange,
    pendingOperation,
  ]);

  // If the server card version changes while not locked in answer_pending, clear stale challenge & options.
  useEffect(() => {
    const prevVersion = prevVersionRef.current;
    prevVersionRef.current = decision.version;
    if (
      prevVersion !== undefined &&
      decision.version !== undefined &&
      prevVersion !== decision.version &&
      !pendingOperation
    ) {
      setChallenge(null);
      setStage1ConfirmedAt(null);
      setConfirmPhraseInput('');
      setSelectedIds(decision.selectedOptionIds ?? []);
    }
  }, [decision.selectedOptionIds, decision.version, pendingOperation]);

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

  const applyResponse = (
    response: Ip01DecisionUiResult,
    source: 'submit' | 'lookup',
    activeHandle?: DecisionPendingOperationHandle | null,
  ): 'settled' | 'needs_reconcile' => {
    setLocalReceipt(null);
    setLocalError(null);
    if (response?.ok && isRecordedState(response.state) &&
        isValidPersistenceReceipt(response.receipt) &&
        (response.httpStatus === undefined || (response.httpStatus >= 200 && response.httpStatus < 300))) {
      setLocalState(response.state);
      setLocalReceipt(response.receipt);
      setLocalExecutionRevoked('executionPermission' in response && response.executionPermission === 'revoked');
      resetChallengeState();
      persistPendingHandle(null);
      return 'settled';
    }
    if (response && !response.ok) {
      const { code, httpStatus, message } = response;
      if (code === 'ACCESS_LOST' || code === 'UNAUTHENTICATED_CLEAR_SCREEN' || httpStatus === 401) {
        setLocalState('access_lost');
        resetChallengeState();
        if (code === 'UNAUTHENTICATED_CLEAR_SCREEN' || httpStatus === 401) {
          clearAllPendingDecisionOperationHandles();
          setPendingOperation(null);
          onPendingOperationChange?.(decision.id, null);
          onSessionRevoked?.(message);
        } else {
          persistPendingHandle(null);
        }
        return 'settled';
      }
      if (code === 'DECISION_REVOKED' || code === 'CONTROL_EPOCH_STALE' ||
          code === 'STALE_CONTROL_EPOCH' || code === 'REVOKED' ||
          (response.revoked === true && code !== 'STALE_POLICY_EPOCH')) {
        setLocalState('revoked');
        setLocalRevokedReason(response.revokedReason ?? message);
        resetChallengeState();
        persistPendingHandle(null);
        if (code === 'CONTROL_EPOCH_STALE' || httpStatus === 401) {
          clearAllPendingDecisionOperationHandles();
          onSessionRevoked?.(message);
        }
        return 'settled';
      }
      // On initial submit, explicit immediate rejection codes may return to read;
      // on lookup of an already answer_pending operation, bare 409 MUST NEVER unlock without reconcile.
      if (
        source === 'submit' &&
        (code === 'DECISION_PERMISSION_DENIED' ||
          code === 'DOUBLE_CONFIRM_REQUIRED' ||
          code === 'CONFLICT_PARAMS_OR_INVALIDATED')
      ) {
        setLocalState('read');
        setLocalError(message);
        resetChallengeState();
        persistPendingHandle(null);
        return 'settled';
      }
      if (source === 'lookup' && (httpStatus === 409 || code === 'DECISION_RECEIPT_UNVERIFIED')) {
        if (activeHandle) {
          persistPendingHandle(activeHandle);
        }
        setLocalState('answer_pending');
        setLocalError('原决定回执暂未核实（409），保持答复待核，请核对提交终态。');
        return 'needs_reconcile';
      }
    }
    if (activeHandle) {
      persistPendingHandle(activeHandle);
    }
    setLocalState('answer_pending');
    setLocalError('暂未取得可核对的答复，请查询原决定。');
    return 'needs_reconcile';
  };

  const applyReconcileResult = (
    reconciled: DecisionOperationReconcileResult,
    handle: DecisionPendingOperationHandle,
  ) => {
    if (
      reconciled.operationId !== handle.operationId ||
      reconciled.decisionId !== decision.id
    ) {
      setLocalState('answer_pending');
      setLocalError('核对回执与当前待核提交不匹配，保持答复待核。');
      return;
    }

    if (reconciled.status === 'access_lost') {
      setLocalState('access_lost');
      resetChallengeState();
      clearAllPendingDecisionOperationHandles();
      setPendingOperation(null);
      onPendingOperationChange?.(decision.id, null);
      onSessionRevoked?.(reconciled.reason ?? '查看权限已失效。');
      return;
    }

    if (reconciled.status === 'revoked') {
      setLocalState('revoked');
      setLocalRevokedReason(reconciled.reason);
      resetChallengeState();
      persistPendingHandle(null);
      return;
    }

    if (reconciled.status === 'committed') {
      if (!isValidPersistenceReceipt(reconciled.receipt)) {
        setLocalState('answer_pending');
        setLocalError('核对返回缺少有效服务端回执，保持答复待核。');
        return;
      }
      const committedOptions =
        reconciled.selectedOptionIds && reconciled.selectedOptionIds.length > 0
          ? [...reconciled.selectedOptionIds]
          : handle.selectedOptionIds;
      const finalState: RecordedDecisionState =
        reconciled.state && isRecordedState(reconciled.state)
          ? reconciled.state
          : inferCommittedStateFromOptions(committedOptions);
      setSelectedIds(committedOptions);
      setLocalState(finalState);
      setLocalReceipt(reconciled.receipt);
      setLocalExecutionRevoked(reconciled.executionPermission === 'revoked');
      setLocalError(null);
      resetChallengeState();
      persistPendingHandle(null);
      return;
    }

    if (reconciled.status === 'rejected') {
      // Version changed on the original card: clear old challenge AND clear old options, trigger refresh, NEVER auto-submit.
      if (reconciled.versionChanged) {
        resetChallengeState();
        setSelectedIds([]);
        persistPendingHandle(null);
        void onRefreshDecision?.(decision.id);
        if (reconciled.decisionStillAnswerable) {
          setLocalState('read');
          setLocalError(
            reconciled.reason
              ? `原决定版本已变更，已清空旧选项，请重读后重新确认：${reconciled.reason}`
              : '原决定版本已变更，已清空旧选项，请重读后重新确认。',
          );
        } else {
          setLocalState('answer_pending');
          setLocalError(
            '原决定版本已变更且当前不可继续答复，请刷新查看最新状态。',
          );
        }
        return;
      }

      // Terminal rejected + original card still answerable + same version:
      // clear old challenge and return to `read` so the human may explicitly re-confirm.
      if (
        reconciled.decisionStillAnswerable &&
        reconciled.canResetChallengeAndReconfirm !== false
      ) {
        resetChallengeState();
        persistPendingHandle(null);
        setLocalState('read');
        setLocalError(
          reconciled.reason
            ? `原提交已被服务端拒绝，旧挑战已清理，可重新确认：${reconciled.reason}`
            : '原提交已被服务端拒绝，旧挑战已清理，可重新确认。',
        );
        return;
      }

      // Rejected, but card is no longer answerable (e.g. already resolved/closed elsewhere).
      resetChallengeState();
      setSelectedIds([]);
      persistPendingHandle(null);
      void onRefreshDecision?.(decision.id);
      setLocalState('answer_pending');
      setLocalError(
        reconciled.reason
          ? `原决定当前不可继续答复：${reconciled.reason}`
          : '原决定当前不可继续答复，请刷新查看最新状态。',
      );
      return;
    }

    // `pending` or `unknown`: MUST remain strictly locked in `answer_pending` and retain pending handle.
    setLocalState('answer_pending');
    setLocalError(
      reconciled.status === 'pending'
        ? '原提交仍在服务端处理中，保持答复待核，请稍后再次核对。'
        : '暂未核实原提交终态，保持答复待核，禁止重复提交。',
    );
  };

  const lookupOriginal = async () => {
    const canLookup = Boolean(onLookupDecision);
    const canReconcile = Boolean(onReconcileDecisionOperation && pendingOperation);
    if ((!canLookup && !canReconcile) || lookingUp || visualState !== 'answer_pending' || isRevoked) {
      return;
    }
    setLookingUp(true);
    try {
      let shouldReconcile = true;
      if (onLookupDecision) {
        const lookupRes = await onLookupDecision(decision.id);
        const outcome = applyResponse(lookupRes, 'lookup', pendingOperation);
        shouldReconcile = outcome === 'needs_reconcile';
      }

      if (shouldReconcile && onReconcileDecisionOperation && pendingOperation) {
        const reconciled = await onReconcileDecisionOperation({
          decisionId: decision.id,
          operationId: pendingOperation.operationId,
          botId: decision.botId,
          expectedVersion: pendingOperation.expectedVersion,
          expectedPolicyEpoch: pendingOperation.expectedPolicyEpoch,
          selectedOptionIds: [...pendingOperation.selectedOptionIds],
        });
        applyReconcileResult(reconciled, pendingOperation);
      }
    } catch {
      setLocalState('answer_pending');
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

    const expectedVersion = challenge?.version ?? decision.version;
    const expectedPolicyEpoch = challenge?.policyEpoch ?? decision.policyEpoch;
    const operationId = mintStableDecisionOperationId(
      decision.id,
      expectedVersion,
      expectedPolicyEpoch,
      selectedIds,
    );
    const submittedHandle: DecisionPendingOperationHandle = {
      operationId,
      decisionId: decision.id,
      botId: decision.botId,
      expectedVersion,
      expectedPolicyEpoch,
      selectedOptionIds: [...selectedIds],
      submittedAt: confirmedStage2At,
    };

    setLocalError(null);
    setLocalState('pending_verify');
    setLocalReceipt(null);
    persistPendingHandle(submittedHandle);

    const payload: Wb30DecisionSubmitPayload = {
      operationId,
      decisionId: decision.id,
      botId: decision.botId,
      selectedOptionIds: [...selectedIds],
      rationale: rationale.trim() ? rationale.trim() : undefined,
      confirmedStage1At: stage1ConfirmedAt,
      confirmedStage2At,
      ...(displayedNotice !== undefined ? { displayedNotice } : {}),
      expectedVersion,
      expectedPolicyEpoch,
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
      applyResponse(await onSubmitDecision(payload), 'submit', submittedHandle);
    } catch {
      persistPendingHandle(submittedHandle);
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

  const canTriggerLookup = Boolean(
    onLookupDecision || (onReconcileDecisionOperation && pendingOperation),
  );

  return (
    <article
      className="p1-decision-card"
      data-testid={`decision-card-${decision.id}`}
      data-decision-state={visualState}
      data-risk-level={decision.riskLevel}
      data-pending-operation-id={pendingOperation?.operationId}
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

      {visualState === 'answer_pending' && canTriggerLookup && !isRevoked && (
        <button
          type="button"
          className="p1-btn"
          disabled={lookingUp}
          onClick={() => { void lookupOriginal(); }}
          data-testid={`decision-lookup-btn-${decision.id}`}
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
                    resetChallengeState();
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
