'use client';

import { useEffect, useRef, useState } from 'react';
import { Ip01ReportPanel } from './Ip01ReportPanel';
import type {
  CockpitMessage, Ip01CockpitActions, Ip01DraftItem, Ip01FormalOperation, Ip01MessageScope, Ip01Work,
} from '../types';

const operationLabels: Record<string, string> = {
  accepted: '待调度',
  reserved: '已保留执行位置',
  launch_pending: '启动待核',
  started: '启动已证实',
  taken_over: '服务端已接手',
  unverifiable: '进展待核',
  stop_pending_verification: '停止待核',
  stopped: '已停止',
  completed: '已完成',
  failed: '执行失败',
  timed_out: '执行超时',
  decision_execution_unverified: '决定已记录，执行待核',
};

export function Ip01PreviewPanel({ actions, botId, scope, messages, readOnly, displayedNotice, draftVersion }: {
  actions: Ip01CockpitActions;
  botId: string;
  scope?: Ip01MessageScope | null;
  messages: readonly CockpitMessage[];
  readOnly: boolean;
  displayedNotice(): string | undefined;
  draftVersion: number;
}) {
  const [drafts, setDrafts] = useState<Ip01DraftItem[]>([]);
  const [operations, setOperations] = useState<Ip01FormalOperation[]>([]);
  const [reports, setReports] = useState<Awaited<ReturnType<Ip01CockpitActions['today']>>>([]);
  const [messageId, setMessageId] = useState('');
  const [title, setTitle] = useState('');
  const [work, setWork] = useState<Ip01Work | null>(null);
  const [operationId, selectOperation] = useState('');
  const [lateOutput, setLateOutput] = useState<{ operationId: string; entries: Awaited<ReturnType<Ip01CockpitActions['lateOutput']>> }>();
  const [operation, setOperation] = useState<Ip01FormalOperation>();
  const [editing, setEditing] = useState<{ draft: Ip01DraftItem; body: string }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const commandBusy = useRef(false);

  useEffect(() => {
    let active = true;
    actions.listDrafts(botId).then((items) => { if (active) setDrafts(items); })
      .catch((err: Error) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [actions, botId, draftVersion]);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const items = await actions.listFormal();
        if (!active) return;
        setOperations(items);
        if (!operationId) selectOperation(items[0]?.operationId ?? '');
        if (operationId && items.some((item) => item.operationId === operationId && item.phase !== 'accepted')) {
          const view = await actions.viewFormal(operationId);
          if (active) setOperation(view);
        }
        const today = await actions.today();
        if (active) setReports(today);
      } catch (err) {
        if (active && err instanceof Error) setError(err.message);
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => { active = false; clearInterval(timer); };
  }, [actions, operationId]);

  async function act(fn: () => Promise<void>) {
    if (commandBusy.current) return;
    commandBusy.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作待核。');
    } finally {
      commandBusy.current = false;
      setBusy(false);
    }
  }

  const locked = readOnly || busy;
  const current = operation?.operationId === operationId
    ? operation : operations.find((item) => item.operationId === operationId);
  const canStop = Boolean(current &&
    !['stopped', 'completed', 'failed', 'timed_out'].includes(current.phase));
  const source = scope && messageId ? { ...scope, messageId } : null;
  return (
    <details className="p1-decision-card">
      <summary>草稿、交办与今日核对</summary>
      {error && <p role="alert">{error}</p>}
      <section aria-label="私有草稿">
        <h3>私有草稿</h3>
        {!drafts.length && <p>还没有草稿。</p>}
        {drafts.map((draft) => (
          <div key={draft.draftId}>
            <p>{draft.body}</p>
            {draft.workItemId ? (
              <>
                <p>已批准为工作项 {draft.workItemId}</p>
                <button type="button" className="p1-btn" disabled={locked}
                  onClick={() => void act(async () => {
                    if (draft.conversationId) selectOperation(await actions.submitDraftWork(botId, draft, displayedNotice()));
                    else {
                      await actions.approveDraft(botId, draft);
                      setDrafts(await actions.listDrafts(botId));
                    }
                  })}>{draft.conversationId ? '批准并提交草稿工作项' : '恢复已批准工作项'}</button>
              </>
            ) : (
              <>
                <button type="button" className="p1-btn" disabled={locked}
                  onClick={() => setEditing({ draft, body: draft.body })}>编辑草稿</button>
                <button type="button" className="p1-btn" disabled={locked}
                  onClick={() => void act(async () => {
                    await actions.approveDraft(botId, draft);
                    setDrafts(await actions.listDrafts(botId));
                  })}>批准创建工作项</button>
              </>
            )}
          </div>
        ))}
        {editing && (
          <form onSubmit={(event) => {
            event.preventDefault();
            void act(async () => {
              await actions.editDraft(botId, editing.draft, editing.body);
              setDrafts(await actions.listDrafts(botId));
              setEditing(undefined);
            });
          }}>
            <label>编辑草稿<textarea value={editing.body} disabled={locked}
              onChange={(event) => setEditing({ ...editing, body: event.target.value })} /></label>
            <button type="submit" className="p1-btn" disabled={locked || !editing.body.trim()}>保存修改</button>
            <button type="button" className="p1-btn" onClick={() => setEditing(undefined)}>取消编辑</button>
          </form>
        )}
      </section>
      {scope && (
        <section aria-label="正式交办">
          <h3>正式交办</h3>
          <label>交办来源<select disabled={locked} value={messageId} onChange={(e) => setMessageId(e.target.value)}>
            <option value="">选择原话</option>
            {messages.filter(({ role }) => role === 'user').map((message) => (
              <option key={message.id} value={message.id}>{message.content.slice(0, 100)}</option>
            ))}
          </select></label>
          <label>工作标题<input value={title} disabled={locked} onChange={(e) => setTitle(e.target.value)} /></label>
          <button type="button" className="p1-btn" disabled={locked || !source || !title.trim()}
            onClick={() => void act(async () => {
              if (source) setWork(await actions.recordWork(source, title));
            })}>记录交办</button>
          {work && (
            <>
              <button type="button" className="p1-btn" onClick={() => void act(() => actions.openSource(work.originalSource))}>定位原话</button>
              <button type="button" className="p1-btn" disabled={locked || !source || !title.trim()}
                onClick={() => void act(async () => {
                  if (source) setWork(await actions.recordWork(source, title, work));
                })}>记录改口</button>
              <button type="button" className="p1-btn" disabled={locked}
                onClick={() => void act(async () => selectOperation(await actions.submitFormal(work, displayedNotice())))}>
                批准并提交正式交办
              </button>
            </>
          )}
        </section>
      )}
      <section aria-label="服务端交办进度">
        <h3>服务端交办进度</h3>
        {operations.length > 0 && (
          <label>操作号<select value={operationId} onChange={(e) => selectOperation(e.target.value)}>
            {operations.map((item) => <option key={item.operationId} value={item.operationId}>{item.operationId}</option>)}
          </select></label>
        )}
        {current && (
          <>
            <p role="status">{operationLabels[current.phase] ?? '进展待核'}</p>
            {current.lastConfirmedSeq ? <p>已确认至第 {current.lastConfirmedSeq} 条 {current.lastConfirmedAt}</p> : null}
            <button type="button" className="p1-btn" disabled={busy} onClick={() => void act(async () => {
              setLateOutput({ operationId: current.operationId, entries: await actions.lateOutput(current.operationId) });
            })}>查证迟到输出</button>
            {lateOutput?.operationId === current.operationId && (
              <div aria-label="迟到输出归档">
                {lateOutput.entries.length ? lateOutput.entries.map(({ seq, chunk }) => <pre key={seq}>{chunk}</pre>)
                  : <p>暂无归档输出。</p>}
              </div>
            )}
            {canStop && <button type="button" className="p1-btn" disabled={busy} onClick={() => void act(async () => {
              await actions.stopFormal(current.operationId);
              setOperation(await actions.viewFormal(current.operationId));
            })}>独立停止</button>}
          </>
        )}
      </section>
      <Ip01ReportPanel actions={actions} readOnly={readOnly} scope={scope} messages={messages} />
      <section aria-label="今日只读报告">
        <h3>今日只读报告</h3>
        {reports.map(({ reportId, version, status }) => (
          <p key={`${reportId}:${version}`}>{reportId} v{version} · {
            status === 'revealed' ? '已揭示' : status === 'collecting' ? '封存收集中' : '同源待核'
          }</p>
        ))}
      </section>
    </details>
  );
}
