import { useCallback, useEffect, useState, type RefObject } from 'react';
import { Download, RefreshCw, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import {
  desktopUpdaterAction,
  normalizeSecurityError,
  type UpdaterAction,
  type UpdaterStatusSnapshot,
} from '../lib/tauriBridge';

export interface GuardedUpdaterActionParams {
  action: UpdaterAction;
  expectedViewGen: number;
  getCurrentViewGen: () => number;
  runUpdaterAction: (action: UpdaterAction) => Promise<UpdaterStatusSnapshot>;
  setLoading: (loading: boolean) => void;
  setConfirming: (confirming: boolean) => void;
  setError: (err: string | null) => void;
  setSnapshot: (snap: UpdaterStatusSnapshot) => void;
  /** PR-B-S2-01: Clears stale pending token card on non-cancel install failure. */
  onClearPendingOnInstallFailure?: () => void;
}

/**
 * Fail-Closed sessionViewGenerationRef guard for async updater calls:
 * discards late resolves/rejects whenever C01 native revoke advances `sessionViewGenerationRef`
 * so a stale IPC response can NEVER resurrect UI state after revocation.
 */
export async function runGuardedUpdaterAction({
  action,
  expectedViewGen,
  getCurrentViewGen,
  runUpdaterAction,
  setLoading,
  setConfirming,
  setError,
  setSnapshot,
  onClearPendingOnInstallFailure,
}: GuardedUpdaterActionParams): Promise<void> {
  const isInstall = action.action === 'confirm_install_and_relaunch';
  if (isInstall) {
    setConfirming(true);
  } else {
    setLoading(true);
  }
  setError(null);
  try {
    const snap = await runUpdaterAction(action);
    if (getCurrentViewGen() !== expectedViewGen) {
      return;
    }
    setSnapshot(snap);
  } catch (err) {
    if (getCurrentViewGen() !== expectedViewGen) {
      return;
    }
    const normalized = normalizeSecurityError(err);
    setError(`${normalized.code}: ${normalized.message}`);
    // PR-B-S2-01: On install failure (anything except explicit user Cancel), the backend
    // consumed the single-use pending_token -> clear stale pending card so user re-checks cleanly.
    if (isInstall && normalized.code !== 'UPDATE_USER_CANCELLED') {
      onClearPendingOnInstallFailure?.();
    }
  } finally {
    if (getCurrentViewGen() === expectedViewGen) {
      if (isInstall) {
        setConfirming(false);
      } else {
        setLoading(false);
      }
    }
  }
}

function formatArtifactBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${Math.round(bytes)} B`;
}

function formatUpdaterStateBadge(snapshot: UpdaterStatusSnapshot | null): {
  label: string;
  toneClass: string;
} {
  if (!snapshot || !snapshot.configured || snapshot.state === 'not_configured') {
    return { label: 'Fail-Closed 默认关闭', toneClass: 'tone-warn' };
  }
  switch (snapshot.state) {
    case 'update_available':
      return {
        label: `已验真新版本 v${snapshot.pending_update?.version ?? ''}`,
        toneClass: 'tone-good',
      };
    case 'up_to_date':
      return { label: '已是最新版本', toneClass: 'tone-good' };
    case 'installing':
      return { label: '校验并安装中', toneClass: 'tone-info' };
    case 'relaunching':
      return { label: '正在重启应用', toneClass: 'tone-info' };
    case 'idle':
    default:
      return { label: '签名更新就绪', toneClass: 'tone-info' };
  }
}

export interface UpdaterStatusModalProps {
  /** Strictly unmounted (returns null + resets state) when desktop session is unauthenticated or locked. */
  isAuthenticated: boolean;
  /** Monotonic view generation bumped synchronously on C01 revoke to discard late updater IPC responses. */
  sessionViewGenerationRef: RefObject<number>;
  /** Optional test/preview overrides (zero production side effects). */
  initialOpen?: boolean;
  initialSnapshot?: UpdaterStatusSnapshot | null;
  runUpdaterActionImpl?: (action: UpdaterAction) => Promise<UpdaterStatusSnapshot>;
}

/**
 * Standalone W4 PR-b Verified Auto-Updater trigger pill + confirmation modal.
 * - Renders inside `.desktop-workspace-area` strictly below `.top-governance-bar` (`z-index: 80 < 100`),
 *   preserving 0% occlusion of the 54-char `INTERNAL_SELF_USE_NOTICE` banner.
 * - Contains ZERO raw filesystem paths or session/auth credentials.
 */
export function UpdaterStatusModal({
  isAuthenticated,
  sessionViewGenerationRef,
  initialOpen = false,
  initialSnapshot = null,
  runUpdaterActionImpl = desktopUpdaterAction,
}: UpdaterStatusModalProps) {
  const [modalOpen, setModalOpen] = useState<boolean>(initialOpen);
  const [snapshot, setSnapshot] = useState<UpdaterStatusSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState<boolean>(false);
  const [confirming, setConfirming] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAuthenticated) {
      setModalOpen(false);
      setSnapshot(null);
      setLoading(false);
      setConfirming(false);
      setError(null);
    }
  }, [isAuthenticated]);

  const executeAction = useCallback(
    async (action: UpdaterAction) => {
      if (!isAuthenticated) {
        return;
      }
      const expectedViewGen = sessionViewGenerationRef.current;
      await runGuardedUpdaterAction({
        action,
        expectedViewGen,
        getCurrentViewGen: () => sessionViewGenerationRef.current,
        runUpdaterAction: runUpdaterActionImpl,
        setLoading,
        setConfirming,
        setError,
        setSnapshot,
        onClearPendingOnInstallFailure: () => {
          setSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  state: prev.configured ? 'idle' : 'not_configured',
                  update_available: false,
                  pending_update: null,
                }
              : prev,
          );
        },
      });
    },
    [isAuthenticated, runUpdaterActionImpl, sessionViewGenerationRef],
  );

  if (!isAuthenticated) {
    return null;
  }

  const badge = formatUpdaterStateBadge(snapshot);
  const isUnconfigured =
    snapshot !== null &&
    (!snapshot.configured ||
      snapshot.state === 'not_configured' ||
      snapshot.reason_code === 'UPDATER_NOT_CONFIGURED');
  const pending = snapshot?.update_available ? snapshot.pending_update : null;

  const pillLabel = pending
    ? `发现更新 v${pending.version}`
    : isUnconfigured
      ? '更新 · 默认关闭'
      : '签名更新';

  return (
    <>
      <button
        type="button"
        className={`chip ${pending ? 'tone-good' : isUnconfigured ? 'tone-warn' : 'tone-info'}`}
        style={{
          border: '1px solid var(--stroke)',
          cursor: 'pointer',
        }}
        aria-expanded={modalOpen}
        onClick={() => {
          const nextOpen = !modalOpen;
          setModalOpen(nextOpen);
          if (nextOpen) {
            void executeAction({ action: 'get_status' });
          }
        }}
        data-testid="desktop-updater-pill"
      >
        <Download size={12} aria-hidden="true" />
        <span>{pillLabel}</span>
      </button>

      {modalOpen && (
        <div
          className="desktop-overlay-backdrop desktop-modal-backdrop"
          style={{ zIndex: 80 }}
          role="dialog"
          aria-modal="true"
          aria-label="签名验真自动更新"
          data-testid="desktop-updater-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !confirming) {
              setModalOpen(false);
            }
          }}
        >
          <div
            className="desktop-modal-card"
            style={{ zIndex: 81 }}
            data-testid="desktop-updater-modal-card"
          >
            <div className="desktop-overlay-header">
              <div className="h" style={{ gap: 8 }}>
                <ShieldCheck size={15} aria-hidden="true" />
                <div>
                  <strong style={{ fontSize: 13 }}>签名验真自动更新</strong>
                  <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
                    ECDSA P-256 + 流式 SHA-256 + 运行包信任锚校验
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="btn ghost"
                disabled={confirming}
                aria-label="关闭更新弹窗"
                onClick={() => setModalOpen(false)}
                data-testid="desktop-updater-close-btn"
                style={{ padding: '4px 6px' }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>

            <div className="desktop-overlay-body stack" style={{ gap: 12 }}>
              <div className="between wrap" style={{ gap: 8 }}>
                <div className="h" style={{ gap: 8 }}>
                  <span className="caps">当前版本</span>
                  <code data-testid="desktop-updater-current-version">
                    v{snapshot?.current_version ?? '0.1.0'}
                  </code>
                </div>
                <span
                  className={`chip ${badge.toneClass}`}
                  data-testid="desktop-updater-state-badge"
                >
                  {badge.label}
                </span>
              </div>

              {isUnconfigured && (
                <div
                  className="notice warn"
                  role="status"
                  data-testid="desktop-updater-unconfigured-notice"
                >
                  <ShieldAlert
                    size={16}
                    aria-hidden="true"
                    style={{ flex: 'none', marginTop: 2 }}
                  />
                  <div className="stack" style={{ gap: 4 }}>
                    <strong>未配置发布公钥（Fail-Closed 默认关闭）</strong>
                    <span>
                      当前构建未在编译期注入正式发布公钥与白名单 HTTPS 更新清单地址。所有检查与安装请求均默认
                      Fail-Closed 拒绝，严禁跳过签名验真或接受未钉扎来源。
                    </span>
                  </div>
                </div>
              )}

              {!isUnconfigured && snapshot && !pending && (
                <div className="notice soft" data-testid="desktop-updater-status-notice">
                  <div className="stack" style={{ gap: 4 }}>
                    <strong>{snapshot.message}</strong>
                    <span style={{ fontSize: 12, color: 'var(--mut)' }}>
                      仅接受编译期白名单 HTTPS 更新源，并严格执行 SemVer 防降级与运行包 Team ID 信任锚核验。
                    </span>
                  </div>
                </div>
              )}

              {pending && (
                <div
                  className="tile stack"
                  style={{ gap: 8 }}
                  data-testid="desktop-updater-pending-card"
                >
                  <div className="between wrap" style={{ gap: 8 }}>
                    <strong style={{ fontSize: 13.5 }}>
                      目标版本 v{pending.version}
                    </strong>
                    <span className="chip tone-good">ECDSA P-256 已验真</span>
                  </div>
                  <div className="detail" style={{ margin: 0 }}>
                    <i>发布通道</i>
                    <span>
                      {pending.channel} · 架构 {pending.arch} · 最低 macOS {pending.min_os_version}
                    </span>
                  </div>
                  <div className="detail" style={{ margin: 0 }}>
                    <i>包体校验</i>
                    <code data-testid="desktop-updater-sha-prefix">
                      SHA-256 {pending.artifact_sha256_prefix}… ·{' '}
                      {formatArtifactBytesCompact(pending.artifact_size_bytes)}
                    </code>
                  </div>
                  {pending.release_notes.length > 0 && (
                    <div
                      className="code-block"
                      style={{ maxHeight: 120, overflowY: 'auto' }}
                      data-testid="desktop-updater-release-notes"
                    >
                      {pending.release_notes}
                    </div>
                  )}
                  <div className="notice info" style={{ padding: '8px 10px', fontSize: 12 }}>
                    点击下方确认按钮后，将先弹出 macOS 原生系统确认对话框（默认取消），随后流式下载、校验
                    SHA-256 / ZIP 门禁 / 代码签名并同卷原子替换重启。
                  </div>
                </div>
              )}

              {error && (
                <div
                  className="notice bad"
                  role="alert"
                  data-testid="desktop-updater-error"
                >
                  <span>{error}</span>
                </div>
              )}

              <div className="between wrap" style={{ gap: 8, paddingTop: 4 }}>
                <button
                  type="button"
                  className="btn"
                  disabled={loading || confirming}
                  onClick={() => void executeAction({ action: 'check' })}
                  data-testid="desktop-updater-check-btn"
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>{loading ? '检查中…' : '检查更新'}</span>
                </button>

                <div className="h" style={{ gap: 8 }}>
                  {pending && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={loading || confirming}
                      onClick={() =>
                        void executeAction({
                          action: 'confirm_install_and_relaunch',
                          pending_token: pending.pending_token,
                        })
                      }
                      data-testid="desktop-updater-confirm-btn"
                    >
                      <Download size={13} aria-hidden="true" />
                      <span>{confirming ? '等待系统确认与安装…' : '确认安装并重启'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={confirming}
                    onClick={() => setModalOpen(false)}
                  >
                    关闭
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
