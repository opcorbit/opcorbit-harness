import { Ban, FolderKanban, PlayCircle, RotateCcw, ShieldAlert } from 'lucide-react';
import type { WorkboardRunItem } from '../data/syntheticFixtures';
import type { DesktopAuthStatus } from '../lib/apiClient';

export interface WorkboardPaneProps {
  runs: WorkboardRunItem[];
  policyEpoch: number;
  releaseEpoch: number;
  revocationLog: string[];
  authStatus: DesktopAuthStatus;
  revokePending: boolean;
  revokeError: string | null;
  onRevokeActive: () => void | Promise<void>;
  onRestoreSession: () => void;
}

export function WorkboardPane({
  runs,
  policyEpoch,
  releaseEpoch,
  revocationLog,
  authStatus,
  revokePending,
  revokeError,
  onRevokeActive,
  onRestoreSession,
}: WorkboardPaneProps) {
  const hasRunning = runs.some((r) => r.status === 'running');

  return (
    <div className="stack">
      {revokeError && (
        <div className="notice bad" role="alert" data-testid="workboard-revoke-error">
          <ShieldAlert size={16} aria-hidden="true" style={{ flex: 'none', marginTop: 2 }} />
          <div className="grow">
            <strong>{revokeError}</strong>
          </div>
        </div>
      )}

      <section className="tile stack">
        <div className="between wrap">
          <div className="h">
            <FolderKanban size={16} aria-hidden="true" />
            <h3>S1 单活跃工作项图谱与 C01 独立控制面撤权</h3>
          </div>
          <div className="h">
            <span className="chip tone-info">policyEpoch {policyEpoch}</span>
            <span className="chip tone-info">releaseEpoch {releaseEpoch}</span>
            <span
              className={`chip ${
                authStatus === 'AUTHENTICATED' ? 'tone-good' : 'tone-warn'
              }`}
            >
              {authStatus === 'AUTHENTICATED' ? 'Bearer 已签名' : authStatus}
            </span>
            {hasRunning ? (
              <button
                type="button"
                className="btn danger"
                disabled={revokePending}
                onClick={() => void onRevokeActive()}
              >
                <Ban size={13} aria-hidden="true" />
                <span>
                  {revokePending
                    ? '正在请求 /control/v1/revoke…'
                    : '执行 C01 撤权并提升纪元'}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="btn primary"
                onClick={onRestoreSession}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>重新登录验证并恢复视图</span>
              </button>
            )}
          </div>
        </div>

        <small>
          S1 仅允许单活跃 Run 在槽位内执行；点击撤权将携带{' '}
          <code>Authorization: Bearer</code>、<code>Idempotency-Key</code> 与{' '}
          <code>If-Match</code> 发起真实 <code>POST /control/v1/revoke</code>，仅在服务端返回{' '}
          <code>2xx</code> 权威回执后提升纪元并清屏；控制面不可达或拒绝时严禁伪造本地撤权成功。
        </small>

        {runs.map((run) => (
          <div key={run.runId} className="rowbox">
            <div className="between wrap" style={{ marginBottom: 4 }}>
              <div className="h wrap">
                <span
                  className={`chip ${
                    run.status === 'running'
                      ? 'tone-good'
                      : run.status === 'revoked'
                        ? 'tone-bad'
                        : 'tone-warn'
                  }`}
                >
                  <PlayCircle size={12} aria-hidden="true" />
                  {run.slot} ·{' '}
                  {run.status === 'running'
                    ? '运行中'
                    : run.status === 'revoked'
                      ? '已撤权终止'
                      : '排队等待'}
                </span>
                <strong>{run.title}</strong>
              </div>
              <code className="mono">{run.runId}</code>
            </div>
            <div className="h wrap" style={{ gap: 14 }}>
              <small>代理：{run.agent}</small>
              <small>商机：{run.opportunityId}</small>
              <small>路径：{run.executionMode}</small>
              <small>纪元：epoch {run.policyEpoch}</small>
              <small>时间：{run.startedAt}</small>
            </div>
          </div>
        ))}
      </section>

      <section className="tile stack">
        <h3>C01 撤权与控制面审计回执</h3>
        {revocationLog.length === 0 ? (
          <small>尚未触发撤权；点击上方「执行 C01 撤权并提升纪元」可验证撤权清屏与旧稿纪元失效闭环。</small>
        ) : (
          <div className="code-block">{revocationLog.join('\n')}</div>
        )}
      </section>
    </div>
  );
}
