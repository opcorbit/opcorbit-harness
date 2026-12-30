'use client';

/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ByosBoundaryBanner, NeedsYouDecisionCard, QuotaTrafficLightBar } from '@opcorbit/plane1-cockpit-ui';
import type {
  ApprovalAction, BatchExecutionPlan, EnqueueMergeCandidateInput, HumanApprovalReceipt, MergeQueueItem, MipHealthResponse,
  PipelineRunSnapshot, TriageBucket, TriageProposal, WhiteboxProofCard as MergeProof,
} from './client-types';

const API = '/api/plane1/batch-issues';
const BUCKETS = ['P0-Now', 'P1-Batch', 'P2-Icebox', 'Stale', 'Noise'] as const;
const UNIT_LABELS = {
  SharedPrimitiveSerialUnit: '共享原语串行',
  SameModuleBatchUnit: '同模块合批',
  IsolatedParallelUnit: '隔离并行',
} as const;
const PAUSE_LABELS = {
  paused_wip_limit: '评审 WIP 已满（paused_wip_limit）',
  paused_quota: '配额等待（paused_quota）',
  paused_plan_approval: '等候计划审批',
} as const;

function messageForStatus(status: number): string {
  switch (status) {
    case 401: return '本地 MIP 会话认证失败。';
    case 403: return '请求被本地门禁拒绝，请核对来源、目标和一次性签名回执。';
    case 404: return '本地 MIP 接口或记录不存在，请检查驾驶舱开关并刷新。';
    case 409: return '记录状态已变化，请刷新后核对。';
    case 503: return '无法连接本地 MIP 服务，请启动 mip serve。';
    default: return `本地 MIP 请求失败（HTTP ${status}）。`;
  }
}

async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(API + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    signal,
  });
  if (response.status === 503) {
    const failure: { code?: string } | null = await response.json().catch(() => null);
    if (failure?.code === 'MIP_SESSION_TOKEN_UNAVAILABLE') {
      throw new Error('驾驶舱与本地 MIP 服务需要配置同一个会话令牌。');
    }
  }
  if (!response.ok) throw new Error(messageForStatus(response.status));
  return response.json();
}

function sectionError(error: unknown): string {
  return error instanceof Error ? error.message : '本地 MIP 请求失败。';
}

function ActionButton({ children, onClick, disabled }: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return <button type="button" className="p1-btn" onClick={onClick} disabled={disabled}>{children}</button>;
}

function ApprovalCard({ action, target, digest, label, disabled, onApprove }: {
  action: ApprovalAction;
  target: string;
  digest: string;
  label: string;
  disabled: boolean;
  onApprove: (receipt: HumanApprovalReceipt) => Promise<void>;
}) {
  const [rawReceipt, setRawReceipt] = useState('');
  return (
    <div className="p1-decision-card">
      <label>
        {label}签名回执（JSON）
        <textarea
          className="p1-input p1-mono"
          rows={3}
          value={rawReceipt}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => setRawReceipt(event.target.value)}
        />
      </label>
      <NeedsYouDecisionCard
        decision={{
          id: `${action}:${target}`, botId: 'mip', botName: 'MIP',
          title: label, targetLabel: target,
          summary: `请核对待审批内容的摘要 ${digest} 并使用对应的一次性签名回执。`,
          mode: 'single', riskLevel: 'high', state: 'read', createdAt: '',
          options: [{ id: 'approve', label, destructive: action !== 'plan_yellow_gate' }],
        }}
        readOnly={disabled || !rawReceipt.trim()}
        onSubmitDecision={async () => {
          try {
            const receipt: HumanApprovalReceipt = JSON.parse(rawReceipt);
            if (receipt?.protocol !== 'mip_appr.v1' || receipt.action !== action ||
                receipt.targetId !== target || receipt.payloadSha256 !== digest) {
              throw new Error('回执必须与当前动作、目标和摘要一致。');
            }
            await onApprove(receipt);
            setRawReceipt('');
            // The parent renders the returned operation state. MIP uses its own approval protocol.
            return { ok: false, code: 'CONFLICT_PARAMS_OR_INVALIDATED', message: '已接收服务端操作结果。' };
          } catch (error) {
            return { ok: false, code: 'DECISION_PERMISSION_DENIED', message: sectionError(error) };
          }
        }}
        compact
      />
    </div>
  );
}

function WhiteboxProofCard({ proof, children }: { proof: MergeProof; children?: ReactNode }) {
  return (
    <article className="p1-decision-card" aria-label="合入白盒证据">
      <h4>合入白盒证据 · {proof.branchName}</h4>
      <div className="p1-badge p1-badge-warn">仅人工合入</div>
      <ol>{proof.summary.map((line, index) => <li key={index}>{line}</li>)}</ol>
      <strong>30 秒人工验证</strong>
      <ol>{proof.humanAcceptanceSteps.map((step, index) => <li key={index}>{step}</li>)}</ol>
      {proof.gateLogs.length > 0 && (
        <ul>{proof.gateLogs.map((log) => <li key={log.gateId}>{log.gateId} · 退出码 {log.exitCode ?? '未知'}</li>)}</ul>
      )}
      {proof.autoMergeAllowed === false && children}
    </article>
  );
}

export function BatchIssuesClientView() {
  const [repoSlug, setRepoSlug] = useState('');
  const [proposal, setProposal] = useState<TriageProposal | null>(null);
  const [appliedProposalId, setAppliedProposalId] = useState('');
  const [plan, setPlan] = useState<BatchExecutionPlan | null>(null);
  const [startedPlanId, setStartedPlanId] = useState('');
  const [health, setHealth] = useState<MipHealthResponse | null>(null);
  const [runs, setRuns] = useState<readonly PipelineRunSnapshot[]>([]);
  const [queue, setQueue] = useState<readonly MergeQueueItem[]>([]);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const writeInFlight = useRef(false);
  const refreshVersion = useRef(0);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const version = ++refreshVersion.current;
    setRefreshing(true);
    setRefreshError('');
    try {
      const [currentHealth, currentRuns, currentQueue] = await Promise.all([
        request<MipHealthResponse>('/health', undefined, signal),
        request<readonly PipelineRunSnapshot[]>('/runs', undefined, signal),
        request<readonly MergeQueueItem[]>('/merge-queue', undefined, signal),
      ]);
      if (signal?.aborted || version !== refreshVersion.current) return;
      setHealth(currentHealth);
      setRuns(currentRuns);
      setQueue(currentQueue);
    } catch (error) {
      if (!signal?.aborted && version === refreshVersion.current) setRefreshError(sectionError(error));
    } finally {
      if (!signal?.aborted && version === refreshVersion.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  async function perform(work: () => Promise<void>): Promise<void> {
    if (writeInFlight.current) throw new Error('请等待当前操作完成。');
    writeInFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } finally {
      writeInFlight.current = false;
      setBusy(false);
    }
  }

  function click(work: () => Promise<void>) {
    void perform(work).catch((error: unknown) => setError(sectionError(error)));
  }

  function triage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    click(async () => {
      const proposal = await request<TriageProposal>('/triage', { repoSlug: repoSlug.trim() });
      setProposal(proposal);
      setPlan(null);
      setAppliedProposalId('');
      setStartedPlanId('');
    });
  }

  function startExecution(currentPlan: BatchExecutionPlan, receipt?: HumanApprovalReceipt) {
    return async () => {
      const run = await request<PipelineRunSnapshot>('/runs', {
        planId: currentPlan.planId, yellowApprovalReceipt: receipt,
      });
      setStartedPlanId(currentPlan.planId);
      setRuns((previous) => [run, ...previous.filter((item) => item.runId !== run.runId)]);
      await refresh();
    };
  }

  const counts: Record<TriageBucket, number> = { 'P0-Now': 0, 'P1-Batch': 0, 'P2-Icebox': 0, Stale: 0, Noise: 0 };
  for (const issue of proposal?.issues ?? []) counts[issue.bucket] += 1;
  const quotaPaused = runs.flatMap((run) => run.units).filter((unit) => unit.status === 'paused_quota').length;

  return (
    <div className="p1-root">
      <ByosBoundaryBanner executionMode="byos_internal_self_use" />
      <div className="p1-row" style={{ padding: '6px 12px', flexWrap: 'wrap' }}>
        <QuotaTrafficLightBar quotas={[]} />
        <div className="p1-muted">
          配额用量暂无数据{health && ` · 运行中 ${health.activeRunIds.length} · 等候配额 ${quotaPaused}`}
        </div>
      </div>
      <main style={{ flex: '1 1 auto', overflow: 'auto', padding: '0 16px 24px' }}>
        <div className="p1-between">
          <h1>多 Issue 批处理</h1>
          <ActionButton disabled={busy || refreshing} onClick={() => { void refresh(); }}>
            {refreshing ? '刷新中…' : '刷新运行和队列'}
          </ActionButton>
        </div>
        {refreshError && <p role="alert">{refreshError}</p>}
        {error && <p role="alert">{error}</p>}

        <section aria-labelledby="mip-triage">
          <h2 id="mip-triage">分诊提案</h2>
          <form className="p1-row" onSubmit={triage}>
            <label>仓库 <input className="p1-input" value={repoSlug} placeholder="owner/repo" required
              pattern={String.raw`[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+`} disabled={busy}
              onChange={(event) => setRepoSlug(event.target.value)} /></label>
            <button className="p1-btn p1-btn-primary" disabled={busy}>只读分诊</button>
          </form>
          {proposal && (
            <>
              <p className="p1-row" style={{ flexWrap: 'wrap' }}>
                {BUCKETS.map((bucket) => <span className="p1-badge" key={bucket}>{bucket} · {counts[bucket]}</span>)}
              </p>
              {proposal.issues.length > 0 && (
                <details>
                  <summary>查看分诊清单（{proposal.issues.length}）</summary>
                  <ul>{proposal.issues.map((issue) => <li key={issue.number}>#{issue.number} {issue.title} · {issue.bucket}</li>)}</ul>
                </details>
              )}
              <h3>拟写操作</h3>
              {proposal.proposedMutations.length === 0 ? <p>当前提案无需写入远端。</p> : (
                <ul>{proposal.proposedMutations.map((mutation) => (
                  <li key={`${mutation.issueNumber}:${mutation.kind}`}>
                    #{mutation.issueNumber} {mutation.kind === 'close_issue' ? '关闭 Issue' : `加标签 ${mutation.label}`}
                  </li>
                ))}</ul>
              )}
              {proposal.status === 'applied' || appliedProposalId === proposal.proposalId ? (
                <p role="status">已执行远端写入 {proposal.remoteWritesExecuted} 项。</p>
              ) : proposal.proposedMutations.length > 0 && (
                <ApprovalCard key={proposal.proposalId} action="triage_apply"
                  target={proposal.proposalId} digest={proposal.proposalSha256} label="确认应用分诊提案" disabled={busy}
                  onApprove={(receipt) => perform(async () => {
                    const applied = await request<TriageProposal>('/triage/apply', { proposalId: proposal.proposalId, receipt });
                    setProposal(applied);
                    setAppliedProposalId(applied.proposalId);
                  })} />
              )}
              <ActionButton disabled={busy} onClick={() => click(async () => {
                setPlan(await request<BatchExecutionPlan>('/plan', { proposalId: proposal.proposalId }));
              })}>生成执行计划</ActionButton>
            </>
          )}
        </section>

        <section aria-labelledby="mip-plan">
          <h2 id="mip-plan">冲突域与执行队列</h2>
          {plan && (
            <>
              <ol>
                {plan.waves.map((wave, index) => (
                  <li key={index}>波次 {index + 1} · {wave.length > 1 ? '并行' : '串行'} · {wave.join('、')}</li>
                ))}
              </ol>
              <ul>{plan.units.map((unit) => (
                <li key={unit.unitId}>
                  <span className={unit.riskTier === 'yellow' ? 'p1-badge p1-badge-warn' : 'p1-badge p1-badge-ok'}>
                    {unit.riskTier === 'yellow' ? '黄区 · 待计划审批' : '绿区'}
                  </span>{' '}
                  {unit.unitId} · {UNIT_LABELS[unit.kind]} · {unit.issueNumbers.map((id) => `#${id}`).join('、')}
                  {unit.conflictDomains.length > 0 && ` · 冲突域 ${unit.conflictDomains.join('、')}`}
                  {unit.dependsOnUnitIds.length > 0 && ` · 依赖 ${unit.dependsOnUnitIds.join('、')}`}
                </li>
              ))}</ul>
              {plan.redQuarantinedQueue.length > 0 && (
                <aside className="p1-decision-card">
                  <h3 className="p1-badge p1-badge-danger">红区 · 单开审查队列</h3>
                  <ul>{plan.redQuarantinedQueue.map(({ issue, reasons }) => (
                    <li key={issue.number}>#{issue.number} {issue.title} · {reasons.join('；')}</li>
                  ))}</ul>
                </aside>
              )}
              {startedPlanId === plan.planId ? <p role="status">已提交运行。</p> : plan.units.length > 0 && (
                plan.requiresPlanApproval ? (
                  <ApprovalCard key={plan.planId} action="plan_yellow_gate"
                    target={plan.planId} digest={plan.planSha256} label="确认黄区计划并启动" disabled={busy}
                    onApprove={(receipt) => perform(startExecution(plan, receipt))} />
                ) : (
                  <ActionButton disabled={busy} onClick={() => click(startExecution(plan))}>启动执行</ActionButton>
                )
              )}
              {plan.units.length === 0 && <p>当前计划没有可执行单元。</p>}
            </>
          )}
        </section>

        <section aria-labelledby="mip-runs">
          <h2 id="mip-runs">限流池与运行槽位</h2>
          {health && runs.length === 0 && <p>暂无运行。</p>}
          {runs.map((run) => (
            <article key={run.runId} className="p1-decision-card">
              <div className="p1-between">
                <strong>{run.runId} · {run.status}</strong>
                {(run.status === 'running' || run.status === 'paused') && (
                  <ActionButton disabled={busy} onClick={() => click(async () => {
                    const aborted = await request<PipelineRunSnapshot>(`/runs/${encodeURIComponent(run.runId)}/abort`,
                      { reason: '操作者从批处理驾驶舱强制取消' });
                    setRuns((previous) => previous.map((item) => item.runId === aborted.runId ? aborted : item));
                    await refresh();
                  })}>强制取消</ActionButton>
                )}
              </div>
              <div>并行峰值 {run.peakActiveWorkers} / 上限 {run.maxConcurrency} · 评审 WIP 上限 {run.reviewWipLimit}</div>
              <ul>{run.units.map((unit) => {
                const enqueueInput: EnqueueMergeCandidateInput | null = unit.status === 'succeeded' && unit.branchName &&
                  !queue.some((item) => item.runId === run.runId && item.unitId === unit.unitId)
                  ? { runId: run.runId, repoSlug: run.repoSlug, unitId: unit.unitId, branchName: unit.branchName }
                  : null;
                return (
                  <li key={unit.unitId}>
                  {unit.slotIndex === undefined ? '未占槽' : `槽位 ${unit.slotIndex}`} · {unit.unitId} ·{' '}
                  {unit.status in PAUSE_LABELS ? PAUSE_LABELS[unit.status as keyof typeof PAUSE_LABELS] : unit.status}
                  {unit.pauseReason && ` · ${unit.pauseReason}`}
                  {unit.guardViolation && ` · ${unit.guardViolation}`}
                  {enqueueInput && (
                    <ActionButton disabled={busy} onClick={() => click(async () => {
                      const item = await request<MergeQueueItem>('/merge-queue/enqueue', enqueueInput);
                      setQueue((previous) => [...previous.filter((candidate) => candidate.queueItemId !== item.queueItemId), item]);
                      await refresh();
                    })}>加入合入队列</ActionButton>
                  )}
                  </li>
                );
              })}</ul>
            </article>
          ))}
        </section>

        <section aria-labelledby="mip-merge">
          <h2 id="mip-merge">串行合入队列 {health && `· ${health.queueLength}`}</h2>
          {health && queue.length === 0 && <p>暂无合入候选。</p>}
          {queue.some((item) => item.status === 'queued') && (
            <ActionButton disabled={busy} onClick={() => click(async () => {
              await request<MergeQueueItem | null>('/merge-queue/process-next', {});
              await refresh();
            })}>检查队首候选</ActionButton>
          )}
          {queue.map((item) => (
            <article className="p1-decision-card" key={item.queueItemId}>
              <h3>{item.branchName} · {item.status}</h3>
              {item.reason && <p>{item.reason}</p>}
              {item.status === 'rejected_semantic_conflict' && (
                <div role="status">
                  <strong>语义冲突退回</strong>
                  {item.failedGateId && <p>未通过门禁 {item.failedGateId}</p>}
                  {item.gateLogs?.map((log) => <div key={log.gateId}>{log.gateId} · 退出码 {log.exitCode ?? '未知'} · {log.sha256}</div>)}
                </div>
              )}
              {item.conflictFiles?.length ? <p>冲突文件 {item.conflictFiles.join('、')}</p> : null}
              {item.proof && (
                <WhiteboxProofCard proof={item.proof}>
                  {item.status === 'ready_for_human_merge' && (
                    <ApprovalCard action="merge_queue_execute" target={item.queueItemId}
                      digest={item.proof.proofDigestSha256} label="人工确认合入" disabled={busy}
                      onApprove={(receipt) => perform(async () => {
                        const merged = await request<MergeQueueItem>(`/merge-queue/${encodeURIComponent(item.queueItemId)}/approve`, { receipt });
                        setQueue((previous) => previous.map((candidate) => candidate.queueItemId === merged.queueItemId ? merged : candidate));
                        await refresh();
                      })} />
                  )}
                </WhiteboxProofCard>
              )}
              {item.status === 'ready_for_human_merge' && (
                <ActionButton disabled={busy} onClick={() => {
                  const reason = window.prompt('填写退回原因')?.trim();
                  if (reason) click(async () => {
                    const rejected = await request<MergeQueueItem>(`/merge-queue/${encodeURIComponent(item.queueItemId)}/reject`, { reason });
                    setQueue((previous) => previous.map((candidate) => candidate.queueItemId === rejected.queueItemId ? rejected : candidate));
                    await refresh();
                  });
                }}>退回候选</ActionButton>
              )}
            </article>
          ))}
        </section>
      </main>
    </div>
  );
}
