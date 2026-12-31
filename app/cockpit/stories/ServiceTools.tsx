'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { opcorbitFetch, type SameOriginFetchOptions } from '@/client-runtime';
import type { Actor } from '@contracts/identity';
import type { Story, TaskContext } from './workflows';

const envelope = z.object({
  ok: z.literal(true),
  data: z.unknown(),
  meta: z.object({ workRev: z.number().optional() }).optional(),
});
export async function requestData<T>(path: string, options: SameOriginFetchOptions = {}) {
  const res = await opcorbitFetch('/api/v1/' + path, envelope, options);
  if (!res.ok)
    throw Error(res.status + ' · ' + res.error.message + (res.status === 412 ? ' 请刷新记录后重试。' : ''));
  return { data: res.data.data as T, version: res.data.meta?.workRev };
}
const endpoints: Record<string, string> = {
  devices: 'devices',
  host: 'host-continuity',
  handoffs: 'reconciliation/handoffs',
  campaign: 'campaigns',
  next: 'outcomes',
  follow: 'outcomes',
  reminder: 'reminders',
  split: 'session-tools',
  diff: 'session-tools',
  transfer: 'session-tools',
  compress: 'session-tools',
  fork: 'session-tools',
  research: 'research',
  selection: 'selection-guard',
  grok: 'grok-singlehop',
  cross: 'cross-tool-review',
  migrate: 'migrations-drill',
};
const labels: Record<string, string> = {
  next: '登记下一步',
  follow: '更新跟进',
  reminder: '登记本地提醒',
  split: '生成三项预览',
  diff: '读取离开后的变化',
  transfer: '保存交接记录',
  compress: '压缩会话',
  fork: '创建分支',
  research: '核查本地样本',
  selection: '检查选区',
  grok: '提交到模拟通道',
  cross: '记录临时委派来源',
  migrate: '评估样本',
};
const recordNames: Record<string, string> = {
  outcomes: '跟进事项',
  devices: '已登记设备',
  campaigns: '可见营销草案',
  reminders: '提醒',
  handoffs: '交接记录',
  waitingItems: '待答问题',
  requirementSplits: '需求拆分',
  eodCloseouts: '日结记录',
  sourceDocuments: '来源材料',
  provenances: '来源记录',
  questions: '问题',
  sessions: '会话',
  incidents: '异常',
  activeTodoCount: '进行中',
  originalLedgerMutationsCount: '原账本改动次数',
  authorizedVisibleCount: '可见数量',
};
type Outcome = {
  record: { title: string; outcomeId: string };
  version: number;
  lifecycleState: string;
  sourceVersion: number;
  sourceDigestSha256: string;
};
type Snapshot = Record<string, unknown> & { outcomes?: Outcome[] };
function Records({ data, receipt = false }: { data: Snapshot; receipt?: boolean }) {
  const text = JSON.stringify(
    data,
    (key, value) =>
      /token|secret|passcode|password|sessionId|credential|cookie|bearer|privateKey/i.test(key)
        ? undefined
        : value,
    2,
  );
  const pairs = Object.entries(data).filter(([k, v]) => recordNames[k] || Array.isArray(v));
  return (
    <section className="sw-records">
      <div>
        {pairs.map(([k, v]) => (
          <span key={k}>
            {recordNames[k] ?? k} <b>{Array.isArray(v) ? v.length : String(v)}</b>
          </span>
        ))}
      </div>
      {pairs.length > 0 && pairs.every(([, v]) => (Array.isArray(v) ? v.length === 0 : !v)) && (
        <p>当前身份下暂无相关记录。</p>
      )}
      <details open={receipt || !pairs.length}>
        <summary>{receipt ? '本机服务回执' : '查看返回字段'}</summary>
        <pre>{text}</pre>
      </details>
    </section>
  );
}
function tomorrow() {
  const date = new Date(Date.now() + 86400000);
  return new Date(+date - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function ServiceTools({
  story,
  actor,
  projectId,
  context,
  startNext,
}: {
  story: Story;
  actor: Actor;
  projectId: string;
  context: TaskContext;
  startNext: () => void;
}) {
  const { tool, id } = story,
    path = endpoints[tool];
  const [snapshot, set] = useState<{ data: Snapshot; version?: number }>();
  const [receipt, ack] = useState<Snapshot>();
  const [busy, pending] = useState(false);
  const [error, fail] = useState('');
  const [refresh, reload] = useState(0);
  const [input, edit] = useState(tool === 'diff' ? 'conv_demo' : '');
  const [range, select] = useState([0, input.length]);
  const [source, changeSource] = useState('报价单 A 的更新日期是 12 月 18 日，报价单 B 是 12 月 25 日。');
  const [target, pick] = useState('');
  const [at, schedule] = useState(tomorrow);
  const [kind, choose] = useState('needs_evidence');
  const [repeat, periodic] = useState(false);
  const [approved, confirm] = useState(false);
  const outcomes = snapshot?.data.outcomes ?? [];
  const current = outcomes.find((o) => o.record.outcomeId === target) ?? outcomes[0];
  const paused = current?.lifecycleState === 'paused';
  const takeover = id === 'US-113',
    waiting = id === 'US-097',
    lifecycle = id === 'US-053';
  const label = takeover
    ? '登记本机接手'
    : waiting
      ? '登记待答问题'
      : id === 'US-159'
        ? undefined
        : lifecycle
          ? paused
            ? '核验并重开'
            : '暂停跟进'
          : labels[tool];
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    set(undefined);
    void requestData<Snapshot>(path, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) set(result);
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message);
      });
    return () => controller.abort();
  }, [path, refresh]);
  if (!path) return <p role="alert">该项仅提供原型演练。</p>;
  function command(operationId: string) {
    const conversationId = 'conv_demo',
      actorId = actor.actorId;
    const title = input.trim(),
      dueAt = new Date(at || tomorrow()).toISOString();
    switch (tool) {
      case 'next':
        return {
          action: 'create_next_step',
          sourceKind: 'conversation',
          sourceId: conversationId,
          sourceVersion: 1,
          nextStepKey: operationId,
          title,
          summary: title,
          ownerActorId: actorId,
          followUpDueAt: dueAt,
          externalSend: false,
          mutateOriginalLedger: false,
        };
      case 'follow':
        if (lifecycle && paused)
          return {
            action: 'reopen',
            reason: title,
            evidenceValid: approved,
            verifiedSourceVersion: current.sourceVersion,
            verifiedSourceDigestSha256: current.sourceDigestSha256,
          };
        if (lifecycle)
          return { action: 'pause', reason: title, reviewerActorId: actorId, reviewDueAt: dueAt };
        return {
          action: 'record_followup',
          resultKind: kind,
          basisSummary: title,
          newReviewDueAt: kind === 'completed' ? null : dueAt,
          externalSend: false,
          mutateOriginalLedger: false,
        };
      case 'reminder':
        return waiting
          ? {
              action: 'register_waiting_question',
              waitingItemId: operationId,
              workItemId: 'work_demo',
              branchId: 'review_demo',
              recipientActorId: actorId,
              sharedQuestionKey: 'question_demo',
              questionPrompt: title,
              requiresIndependentApproval: true,
              grantApprovalEpoch: 1,
              currentApprovalEpoch: 1,
              grantExpiresAt: dueAt,
            }
          : {
              action: 'create_reminder',
              title,
              body: title,
              scheduleKind: repeat ? 'periodic_review' : 'one_shot',
              cronOrRule: repeat ? 'FREQ=WEEKLY' : null,
              dueAt,
              pushChannelRequested: false,
            };
      case 'split':
        return { action: 'create_three_task_preview', conversationId, sourceSentence: title };
      case 'diff':
        return { action: 'compute_off_screen_diff', conversationId: title, beforeTurnCount: 0 };
      case 'transfer':
        return {
          action: 'create_retain_tool_handoff',
          toActorId: actorId,
          originalToolName: 'Orca',
          externalTaskRef: 'review-' + operationId,
          statePayload: title,
        };
      case 'compress':
        return {
          action: 'compress_conversation',
          sourceConversationId: conversationId,
          messages: title.split('\n').map((content, i) => ({
            messageId: 'm' + i,
            role: 'user',
            turnIndex: i,
            category: 'goal',
            content,
          })),
        };
      case 'fork':
        return {
          action: 'fork_branch',
          mainConversationId: conversationId,
          mainMessages: [
            {
              messageId: 'm1',
              role: 'user',
              turnIndex: 0,
              content: title,
              createdAt: new Date().toISOString(),
              tokensUsed: Math.ceil(title.length / 2),
            },
          ],
          forkFromMessageId: 'm1',
        };
      case 'research': {
        const url = 'https://example.test/local-report',
          evidenceDate = new Date().toISOString().slice(0, 10);
        return {
          action: 'run_research',
          query: title,
          candidateUrls: [url],
          allowedDomains: ['example.test'],
          controlledOnlineFetchApproved: false,
          sourceDocumentsByUrl: {
            [url]: {
              url,
              title: '本机样本',
              bodyText: source,
              evidenceDate,
              claims: [
                { claimText: source, claimKind: 'fact', locator: '第1段', excerpt: source, evidenceDate },
              ],
            },
          },
        };
      }
      case 'selection':
        return {
          sources: [
            {
              kind: 'text',
              sourceId: 'sample-text',
              fullText: input,
              selection: { mode: 'char_range', startChar: range[0], endChar: range[1] },
            },
          ],
        };
      case 'grok':
        return {
          action: 'submit_question',
          singleQuestionId: operationId,
          returnAnchor: { projectId, threadId: 'demo-thread' },
          questionPrompt: title,
          channelMode: 'synthetic_simulation',
          callbackAllowed: false,
        };
      case 'cross':
        return {
          action: 'record_provenance',
          sessionId: 'sample-' + operationId,
          originChannel: 'cli_delegation',
          sourceToolId: 'codex',
          originalThreadId: 'thread_demo',
          requestedContinuityMode: 'temporary_delegation',
          isTemporaryDelegation: true,
          handoffSummary: title,
        };
      case 'migrate':
        return takeover
          ? {
              action: 'takeover_paused_task',
              sourceTool: 'orca',
              sourceTaskKey: 'demo_' + operationId,
              taskTitle: title,
              externalToolState: 'paused_confirmed_stopped',
              inFlightWorkCount: 0,
              fromActorId: 'reviewer_b',
              toActorId: actorId,
              oldToolHandoffPoint: '合成暂停点',
              conclusions: [
                { conclusionId: 'c1', text: title, epistemicStatus: 'relayed_unverified', evidenceRef: null },
              ],
              newSideAuthorizationGranted: approved,
              authorizedScopeTask: title,
            }
          : {
              action: 'assess_readiness',
              samples: [
                {
                  sampleId: 'sample1',
                  workCategory: title,
                  title,
                  outcome: 'review_only',
                  independentlySignedOff: false,
                  returnStep: '原工具',
                  blockingReason: null,
                  manualMinutesSpent: 8,
                  inFlightOnOrigin: false,
                },
              ],
            };
      default:
        throw Error('仅可查询');
    }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!snapshot || busy || !label || !path) return;
    pending(true);
    fail('');
    ack(undefined);
    try {
      const operationId = crypto.randomUUID(),
        patch = tool === 'follow';
      const result = await requestData<Snapshot>(
        patch ? path + '/' + encodeURIComponent(current!.record.outcomeId) : path,
        {
          method: patch ? 'PATCH' : 'POST',
          operationId,
          idempotencyKey: operationId,
          ifMatchVersion: patch ? current!.version : snapshot.version,
          body: { operationId, ...(patch ? {} : { projectId }), ...command(operationId) },
        },
      );
      ack(result.data);
      confirm(false);
      reload((r) => r + 1);
    } catch (e) {
      fail(e instanceof Error ? e.message : '本机请求未完成');
    } finally {
      pending(false);
    }
  }
  return (
    <div className="sw-summary">
      <h2>{story.entry}</h2>
      <p>
        {projectId} · {label ? '本机演练，记录可能随服务重启清空。' : '仅查询当前身份可见的记录。'}
      </p>
      {label && tool !== 'diff' && snapshot && (
        <div className="flow-source">
          <span>提交内容会写入独立的本机业务项目。</span>
          {context.text && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                const v = context.text!.slice(0, 240);
                edit(v);
                select([0, v.length]);
              }}
            >
              引用当前内容
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => {
              edit(story.sample);
              select([0, story.sample.length]);
            }}
          >
            填入示例
          </button>
        </div>
      )}
      {label &&
        snapshot &&
        (tool !== 'follow' || current ? (
          <form onSubmit={submit}>
            {tool === 'follow' && (
              <label>
                跟进事项
                <select
                  value={current?.record.outcomeId}
                  onChange={(e) => {
                    pick(e.target.value);
                    confirm(false);
                  }}
                >
                  {outcomes.map((o) => (
                    <option key={o.record.outcomeId} value={o.record.outcomeId}>
                      {o.record.title} · {o.lifecycleState} · v{o.version}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {tool === 'follow' && !lifecycle && (
              <label>
                处理结果
                <select value={kind} onChange={(e) => choose(e.target.value)}>
                  <option value="needs_evidence">待补证</option>
                  <option value="completed">已完成</option>
                  <option value="deferred">延期</option>
                </select>
              </label>
            )}
            <label>
              {tool === 'diff'
                ? '会话编号'
                : tool === 'research'
                  ? '要核查的问题'
                  : tool === 'selection'
                    ? '本机测试文字 · 拖选要保留的部分'
                    : '内容或处理依据'}
              <textarea
                required
                rows={3}
                maxLength={240}
                placeholder={story.sample}
                value={input}
                onChange={(e) => {
                  edit(e.target.value);
                  select([0, e.target.value.length]);
                }}
                onSelect={(e) => {
                  const t = e.currentTarget;
                  if (t.selectionEnd > t.selectionStart) select([t.selectionStart, t.selectionEnd]);
                }}
              />
            </label>
            {tool === 'selection' && <p>已选片段 · {input.slice(...range)}</p>}
            {tool === 'research' && (
              <label>
                本地资料 · 不联网
                <textarea
                  required
                  rows={2}
                  maxLength={300}
                  value={source}
                  onChange={(e) => changeSource(e.target.value)}
                />
              </label>
            )}
            {tool === 'reminder' && !waiting && (
              <label>
                <input type="checkbox" checked={repeat} onChange={(e) => periodic(e.target.checked)} />
                每周回顾
              </label>
            )}
            {(['next', 'reminder'].includes(tool) ||
              (tool === 'follow' && (lifecycle ? !paused : kind !== 'completed'))) && (
              <label>
                {waiting ? '到期时间' : '计划时间'}
                <input type="datetime-local" required value={at} onChange={(e) => schedule(e.target.value)} />
              </label>
            )}
            {(takeover || (lifecycle && paused)) && (
              <label>
                <input
                  type="checkbox"
                  required
                  checked={approved}
                  onChange={(e) => confirm(e.target.checked)}
                />
                {takeover
                  ? '确认合成任务已停止，允许本机接手本条样例'
                  : '已核对下方记录的来源与版本，依据有效'}
              </label>
            )}
            <button className="btn primary" disabled={busy || !input.trim()} data-command={tool}>
              {busy ? '提交中…' : label}
            </button>
          </form>
        ) : (
          <p>
            还没有可跟进的事项。
            <button className="btn" onClick={startNext}>
              登记下一步
            </button>
          </p>
        ))}
      {error && <p role="alert">{error}</p>}
      {receipt && <Records data={receipt} receipt />}
      <h3>
        本机记录{' '}
        <button
          className="btn"
          disabled={busy}
          onClick={() => {
            fail('');
            reload((r) => r + 1);
          }}
        >
          刷新
        </button>
      </h3>
      {snapshot ? <Records data={snapshot.data} /> : !error && <p>正在读取…</p>}
    </div>
  );
}
