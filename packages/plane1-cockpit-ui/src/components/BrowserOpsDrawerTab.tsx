'use client';

import { Globe, ShieldAlert } from 'lucide-react';
import type { BrowserOpsState } from '../types';

export interface BrowserOpsDrawerTabProps {
  browserOps?: BrowserOpsState | null;
  onConfirmIrreversible?: (
    actionId: string,
    approved: boolean,
  ) => void | Promise<void>;
  onCaptureScreenshot?: () => void | Promise<void>;
}

const STATUS_LABELS: Record<BrowserOpsState['status'], string> = {
  idle: '待命',
  active: '受控运行中',
  awaiting_confirmation: '等待人工放行',
  disconnected: '未连接',
};

export function BrowserOpsDrawerTab({
  browserOps,
  onConfirmIrreversible,
  onCaptureScreenshot,
}: BrowserOpsDrawerTabProps) {
  if (!browserOps) {
    return (
      <div className="p1-muted" data-testid="browser-ops-empty">
        当前会话暂无受控网页操作实拍上下文。
      </div>
    );
  }

  const pending = browserOps.pendingIrreversibleAction;

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      data-testid="browser-ops-drawer-tab"
    >
      {/* URL & Status */}
      <div
        style={{
          padding: '7px 9px',
          borderRadius: 5,
          border: '1px solid var(--p1-border)',
          background: 'var(--p1-panel)',
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
        }}
      >
        <div className="p1-between">
          <span className="p1-row" style={{ fontWeight: 600, fontSize: 12 }}>
            <Globe size={13} aria-hidden="true" />
            <span>受控网页实拍</span>
          </span>
          <span
            className={
              browserOps.status === 'awaiting_confirmation'
                ? 'p1-badge p1-badge-danger'
                : browserOps.status === 'active'
                  ? 'p1-badge p1-badge-ok'
                  : 'p1-badge'
            }
          >
            {STATUS_LABELS[browserOps.status]}
          </span>
        </div>

        <div
          className="p1-mono p1-truncate"
          style={{
            padding: '4px 6px',
            borderRadius: 4,
            background: 'var(--p1-muted-bg)',
            fontSize: 11.5,
          }}
          data-testid="browser-ops-url"
          title={browserOps.currentUrl ?? undefined}
        >
          {browserOps.currentUrl || '暂无活动 URL'}
        </div>
        {browserOps.pageTitle && (
          <div className="p1-muted p1-truncate">{browserOps.pageTitle}</div>
        )}
      </div>

      {/* Irreversible Action Confirmation Gate */}
      {pending && (
        <div
          role="alertdialog"
          aria-label="不可逆网页操作人工确认"
          data-testid="browser-irreversible-gate"
          style={{
            padding: 10,
            borderRadius: 6,
            border: '1px solid var(--p1-revoked-border)',
            background: 'var(--p1-revoked-bg)',
            color: 'var(--p1-revoked-fg)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div className="p1-row" style={{ fontWeight: 600 }}>
            <ShieldAlert size={14} aria-hidden="true" />
            <span>不可逆动作阻断确认：{pending.title}</span>
          </div>
          <div style={{ fontSize: 12 }}>{pending.actionSummary}</div>
          <div className="p1-mono" style={{ fontSize: 11 }}>
            目标地址：{pending.targetUrl}
          </div>
          <div style={{ fontSize: 11.5 }}>风险说明：{pending.riskNote}</div>
          <div className="p1-row" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
            <button
              type="button"
              className="p1-btn"
              disabled={!onConfirmIrreversible}
              onClick={() => {
                void onConfirmIrreversible?.(pending.actionId, false);
              }}
              data-testid="browser-irreversible-reject-btn"
            >
              拒绝执行
            </button>
            <button
              type="button"
              className="p1-btn p1-btn-danger"
              disabled={!onConfirmIrreversible}
              onClick={() => {
                void onConfirmIrreversible?.(pending.actionId, true);
              }}
              data-testid="browser-irreversible-approve-btn"
            >
              人工确认放行
            </button>
          </div>
        </div>
      )}

      {/* Live Screenshot Frame */}
      <div
        style={{
          border: '1px solid var(--p1-border)',
          borderRadius: 6,
          overflow: 'hidden',
          background: 'var(--p1-panel)',
        }}
      >
        <div
          className="p1-between"
          style={{
            padding: '5px 8px',
            borderBottom: '1px solid var(--p1-border)',
            fontSize: 11.5,
          }}
        >
          <span style={{ fontWeight: 600 }}>实拍画面</span>
          <div className="p1-row">
            {browserOps.screenshotCapturedAt && (
              <span className="p1-muted p1-mono">
                {browserOps.screenshotCapturedAt}
              </span>
            )}
            {onCaptureScreenshot && (
              <button
                type="button"
                className="p1-btn"
                style={{ padding: '2px 7px', fontSize: 11 }}
                onClick={() => {
                  void onCaptureScreenshot();
                }}
                data-testid="browser-ops-capture-btn"
              >
                实拍截图
              </button>
            )}
          </div>
        </div>
        {browserOps.screenshotUrl ? (
          <img
            src={browserOps.screenshotUrl}
            alt="受控网页实拍截图"
            data-testid="browser-ops-screenshot"
            style={{
              display: 'block',
              width: '100%',
              maxHeight: 240,
              objectFit: 'contain',
              background: '#09090b',
            }}
          />
        ) : (
          <div className="p1-muted" style={{ padding: 16, textAlign: 'center' }}>
            尚未收到页面实拍截图帧。
          </div>
        )}
      </div>

      {/* Action Trace */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        <div style={{ fontWeight: 600, fontSize: 12 }}>
          动作轨迹 ({browserOps.actionTrace.length})
        </div>
        {browserOps.actionTrace.length === 0 ? (
          <div className="p1-muted">暂无网页操作轨迹记录。</div>
        ) : (
          <ol
            style={{
              margin: 0,
              padding: 0,
              listStyle: 'none',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
            data-testid="browser-action-trace"
          >
            {browserOps.actionTrace.map((step) => (
              <li
                key={step.id}
                style={{
                  padding: '5px 7px',
                  borderRadius: 5,
                  border: '1px solid var(--p1-border)',
                  background: 'var(--p1-panel)',
                  fontSize: 11.5,
                }}
              >
                <div className="p1-between">
                  <span className="p1-mono" style={{ fontWeight: 600 }}>
                    {step.kind}
                  </span>
                  <span className="p1-muted p1-mono">{step.timestamp}</span>
                </div>
                <div className="p1-truncate" title={step.target}>
                  {step.target}
                </div>
                {step.detail && <div className="p1-muted">{step.detail}</div>}
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
