'use client';

import { useEffect, useState } from 'react';
import type { Ip01CockpitActions, Ip01ReportAssignment, Ip01ReportView, Ip01MessageScope, CockpitMessage } from '../types';

export function Ip01ReportPanel({ actions, readOnly = false, scope, messages = [], initialSelection = '' }: {
  initialSelection?: string;
  actions: Ip01CockpitActions;
  readOnly?: boolean;
  scope?: Ip01MessageScope | null;
  messages?: readonly CockpitMessage[];
}) {
  const [reports, setReports] = useState<Ip01ReportAssignment[]>([]);
  const [selection, select] = useState(initialSelection);
  const [view, setView] = useState<Ip01ReportView>();
  const [rationale, setRationale] = useState('');
  const [verdict, setVerdict] = useState('approve');
  const [busy, setBusy] = useState(false);
  const [findings, setFindings] = useState<Array<{ findingId: string; severity: string; summary: string; evidenceRef: string }>>([]);
  const [feedback, setFeedback] = useState('');
  const selected = reports.find(({ reportId, version }) => `${reportId}:${version}` === selection);
  const seatId = selected?.seatId;

  useEffect(() => {
    let active = true;
    void actions.listReports().then(({ reports: entries }) => {
      if (active) setReports(entries);
    }).catch((error: Error) => { if (active) setFeedback(error.message); });
    return () => { active = false; };
  }, [actions]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setFeedback('');
    try {
      await action();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : '报告待核。');
    } finally {
      setBusy(false);
    }
  }

  function download(original: string) {
    const bytes = Uint8Array.from(atob(original), (byte) => byte.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'internal-report';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <section aria-label="内部报告审阅">
      <h3>内部报告审阅</h3>
      {feedback && <p role="status">{feedback}</p>}
      {scope && messages.length > 0 && (
        <form onSubmit={(event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const previous = fields.get('mode') === 'revise' ? selected : undefined;
          if (fields.get('mode') === 'revise' && !previous) return;
          void run(async () => {
            await actions.prepareReport({
              source: { ...scope, messageId: String(fields.get('messageId')) },
              reportId: previous?.reportId ?? String(fields.get('reportId')).trim(),
              originalRef: String(fields.get('originalRef')).trim(),
              runId: String(fields.get('runId')).trim() || undefined,
              reviewers: { RV1: String(fields.get('RV1')).trim(), RV2: String(fields.get('RV2')).trim() },
              previous,
            });
            setReports((await actions.listReports()).reports);
            setFeedback('内部审阅已建档。');
          });
        }}>
          <label>建档方式<select name="mode"><option value="create">首次建档</option><option value="revise">更新所选报告</option></select></label>
          <label>报告编号<input name="reportId" /></label>
          <label>原件编号<input name="originalRef" required /></label>
          <label>关联的正式操作号<input name="runId" /></label>
          <label>原话<select name="messageId" required>
            <option value="">选择来源消息</option>
            {messages.map(({ id, content }) => <option value={id} key={id}>{content.slice(0, 100)}</option>)}
          </select></label>
          <label>RV1 审阅人<input name="RV1" required /></label>
          <label>RV2 审阅人<input name="RV2" required /></label>
          <button type="submit" className="p1-btn" disabled={busy || readOnly}>批准并建档</button>
        </form>
      )}
      <label>报告版本<select value={selection} disabled={busy} onChange={(event) => {
        select(event.target.value);
        setView(undefined);
        setFeedback('');
        setRationale('');
        setFindings([]);
      }}>
        <option value="">选择报告版本</option>
        {reports.map(({ reportId, version, seatId: seat }) => (
          <option key={`${reportId}:${version}`} value={`${reportId}:${version}`}>
            {reportId} v{version}{seat && ` · ${seat}`}
          </option>
        ))}
      </select></label>
      {selected && (
        <>
          <button type="button" className="p1-btn" disabled={busy} onClick={() => void run(async () => {
            setView(undefined);
            setView(await actions.report({ action: seatId ? 'seat' : 'get', binding: selected, seatId }));
          })}>读取{seatId ? `${seatId} 席位` : '报告审阅'}</button>
          {view && <p>{view.status === 'revealed' ? '两席已揭示' : '封存收集中'}</p>}
          {view?.originalBase64 && <button type="button" className="p1-btn"
            onClick={() => download(view.originalBase64!)}>下载核验原件</button>}
          {seatId && view?.activeSeat === seatId && !view.ownReceipt && (
            <form onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                await actions.report({ action: 'submit', binding: selected, seatId,
                  opinion: { verdict, rationale: rationale.trim(), findings: findings.map((finding) => ({
                    ...finding, evidenceRef: finding.evidenceRef.trim() || null,
                  })) } });
                setView(await actions.report({ action: 'seat', binding: selected, seatId }));
                setRationale('');
                setFindings([]);
                setFeedback('席位回执已记录。');
              });
            }}>
              <label>审阅结论<select value={verdict} onChange={(event) => setVerdict(event.target.value)}>
                <option value="approve">批准</option>
                <option value="request_changes">要求修改</option>
                <option value="p0_block">P0 阻断</option>
              </select></label>
              <label>审阅意见<textarea value={rationale} onChange={(event) => setRationale(event.target.value)} /></label>
              {findings.map((finding, index) => (
                <fieldset key={finding.findingId}>
                  <label>问题等级<select value={finding.severity} onChange={(event) => {
                    const severity = event.target.value;
                    setFindings((items) => items.map((item, i) => i === index ? { ...item, severity } : item));
                  }}><option>P0</option><option>P1</option><option>P2</option></select></label>
                  <label>问题说明<input required value={finding.summary} onChange={(event) => {
                    const summary = event.target.value;
                    setFindings((items) => items.map((item, i) => i === index ? { ...item, summary } : item));
                  }} /></label>
                  <label>证据引用<input value={finding.evidenceRef} onChange={(event) => {
                    const evidenceRef = event.target.value;
                    setFindings((items) => items.map((item, i) => i === index ? { ...item, evidenceRef } : item));
                  }} /></label>
                  <button type="button" onClick={() => setFindings((items) => items.filter((_, i) => i !== index))}>
                    移除问题
                  </button>
                </fieldset>
              ))}
              <button type="button" className="p1-btn" disabled={busy || readOnly || findings.length >= 100}
                onClick={() => setFindings((items) => [...items, {
                  findingId: `finding_${(Number(items.at(-1)?.findingId.split('_')[1]) || 0) + 1}`,
                  severity: verdict === 'p0_block' ? 'P0' : 'P1', summary: '', evidenceRef: '',
                }])}>添加问题</button>
              <button type="submit" className="p1-btn" disabled={busy || readOnly || !rationale.trim() ||
                (verdict === 'p0_block' && !findings.some(({ severity }) => severity === 'P0'))}>封存提交</button>
            </form>
          )}
          {view?.receipts?.map((receipt) => (
            <article key={receipt.seatId}>
              <h4>{receipt.seatId}</h4><p>{receipt.rationale}</p>
              {receipt.findings.map((finding) => (
                <form key={finding.findingId} onSubmit={(event) => {
                  event.preventDefault();
                  const fields = new FormData(event.currentTarget);
                  void run(async () => {
                    await actions.report({ action: 'disposition', binding: selected, disposition: {
                      seatId: receipt.seatId, findingId: finding.findingId,
                      action: fields.get('action'), reason: fields.get('reason'),
                    } });
                    setFeedback('处理回执已记录。');
                  });
                }}>
                  <p>{finding.summary}</p>
                  {!seatId && <>
                    <label>处理结论<select name="action">
                      <option value="adopted">采纳</option>
                      <option value="rejected">拒绝</option>
                      <option value="evidence_requested">要求证据</option>
                    </select></label>
                    <label>处理依据<input name="reason" required /></label>
                    <button type="submit" className="p1-btn" disabled={busy || readOnly}>记录处理结论</button>
                  </>}
                </form>
              ))}
            </article>
          ))}
          {!seatId && view?.status === 'revealed' && (
            <button type="button" className="p1-btn" disabled={busy || readOnly} onClick={() => void run(async () => {
              await actions.adoptReport(selected);
              setFeedback('报告已采纳。');
            })}>采纳报告</button>
          )}
        </>
      )}
    </section>
  );
}
