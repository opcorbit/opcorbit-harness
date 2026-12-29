import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  EyeOff,
  FileCheck2,
  FolderOpen,
  Play,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldX,
} from 'lucide-react';
import {
  F04_DEFAULT_FILENAME,
  F04_STALE_V1_DRAFT,
} from '../data/syntheticFixtures';
import {
  fetchDesktopAuthorizedArtifacts,
  fetchDesktopServerArtifactForExport,
  reopenAndVerifyBoundArtifact,
  type DesktopAuthStatus,
  type DesktopAuthorizedArtifactSummary,
  type DesktopExportedServerArtifact,
  type DesktopServerReopenVerification,
} from '../lib/apiClient';
import {
  computeSha256Hex,
  isTauriRuntime,
  normalizeSecurityError,
  reopenAndVerifyArtifact,
  saveVerifiedArtifact,
  type SavedArtifactReceipt,
  type SecurityCommandError,
  type VerifiedReopenReceipt,
} from '../lib/tauriBridge';

export interface F04ArtifactPanelProps {
  currentReleaseEpoch: number;
  policyEpoch: number;
  serverUrl: string;
  sessionToken: string | null;
  sessionOrigin: string | null;
  authStatus: DesktopAuthStatus;
  backendReachable: boolean;
  revokedCleared: boolean;
  lastFocusRestored: string | null;
  autoRunVerify?: boolean;
  onOpenCommandPalette: () => void;
  onVerificationUpdate: (summary: string) => void;
  onAuthInvalidated?: (reason: string) => void;
  onServerEpochAdvance?: (nextEpoch: number) => void;
}

const F04_DEFAULT_ARTIFACT_ID = 'art_alpha_visible_001';
const F04_STALE_PROBE_FILENAME = 'f04-stale-epoch-probe.md';

export function F04ArtifactPanel({
  currentReleaseEpoch,
  policyEpoch,
  serverUrl,
  sessionToken,
  sessionOrigin,
  authStatus,
  backendReachable,
  revokedCleared,
  lastFocusRestored,
  autoRunVerify = false,
  onOpenCommandPalette,
  onVerificationUpdate,
  onAuthInvalidated,
  onServerEpochAdvance,
}: F04ArtifactPanelProps) {
  const [imeNote, setImeNote] = useState(
    '【本地复核备忘】仅用于中文输入法（IME）与焦点恢复验证，不会篡改或替代服务端不可变工件字节。',
  );
  const [isComposing, setIsComposing] = useState(false);
  const [imeEventsCount, setImeEventsCount] = useState(0);

  const [authorizedArtifacts, setAuthorizedArtifacts] = useState<
    DesktopAuthorizedArtifactSummary[]
  >([]);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string>(
    F04_DEFAULT_ARTIFACT_ID,
  );
  const [exportedArtifact, setExportedArtifact] =
    useState<DesktopExportedServerArtifact | null>(null);
  const [viewClosed, setViewClosed] = useState(true);
  const [savedReceipt, setSavedReceipt] = useState<SavedArtifactReceipt | null>(
    null,
  );
  const [reopenReceipt, setReopenReceipt] =
    useState<VerifiedReopenReceipt | null>(null);
  const [serverVerification, setServerVerification] =
    useState<DesktopServerReopenVerification | null>(null);
  const [reopenRejection, setReopenRejection] =
    useState<SecurityCommandError | null>(null);
  const [staleRejection, setStaleRejection] =
    useState<SecurityCommandError | null>(null);
  const [traversalRejection, setTraversalRejection] =
    useState<SecurityCommandError | null>(null);
  const [busyStep, setBusyStep] = useState<string | null>(null);

  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const autoVerifyRanRef = useRef(false);
  const panelGenRef = useRef<number>(1);
  const inflightControllersRef = useRef<Set<AbortController>>(new Set());

  const normalizedServerUrl = (() => {
    try {
      return new URL(serverUrl.trim()).origin;
    } catch {
      return serverUrl.trim().replace(/\/+$/, '');
    }
  })();

  const isAuthenticatedOnOrigin =
    !revokedCleared &&
    authStatus === 'AUTHENTICATED' &&
    Boolean(sessionToken) &&
    sessionOrigin === normalizedServerUrl;

  const latestContextRef = useRef({
    authenticated: isAuthenticatedOnOrigin,
    revoked: revokedCleared,
    epoch: currentReleaseEpoch,
    origin: normalizedServerUrl,
    token: sessionToken,
  });
  latestContextRef.current = {
    authenticated: isAuthenticatedOnOrigin,
    revoked: revokedCleared,
    epoch: currentReleaseEpoch,
    origin: normalizedServerUrl,
    token: sessionToken,
  };

  const beginPanelRequest = useCallback(() => {
    const controller = new AbortController();
    inflightControllersRef.current.add(controller);
    return {
      controller,
      gen: panelGenRef.current,
      epoch: latestContextRef.current.epoch,
      origin: latestContextRef.current.origin,
      token: latestContextRef.current.token,
    };
  }, []);

  const finishPanelRequest = useCallback((controller: AbortController) => {
    inflightControllersRef.current.delete(controller);
  }, []);

  const isResponseCurrent = useCallback(
    (req: {
      controller: AbortController;
      gen: number;
      epoch: number;
      origin: string;
      token: string | null;
    }) => {
      const cur = latestContextRef.current;
      return (
        !req.controller.signal.aborted &&
        req.gen === panelGenRef.current &&
        cur.authenticated &&
        !cur.revoked &&
        cur.epoch === req.epoch &&
        cur.origin === req.origin &&
        cur.token === req.token
      );
    },
    [],
  );

  const abortInflightRequests = useCallback(() => {
    panelGenRef.current += 1;
    for (const ctrl of inflightControllersRef.current) {
      ctrl.abort();
    }
    inflightControllersRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      abortInflightRequests();
    };
  }, [abortInflightRequests]);

  // Fail-closed screen hygiene (P1-01): on C01 revocation, auth loss, epoch advance, or origin/token switch,
  // immediately bump panelGenRef, abort EVERY in-flight F04 request, and wipe in-memory list/preview/receipts.
  // Persisted disk artifact & .f04-bindings/*.binding.json stay bound to their originalReleaseEpoch.
  useEffect(() => {
    abortInflightRequests();
    if (revokedCleared || !isAuthenticatedOnOrigin) {
      setAuthorizedArtifacts([]);
      setSelectedArtifactId(F04_DEFAULT_ARTIFACT_ID);
      setReopenReceipt(null);
      setServerVerification(null);
      setExportedArtifact(null);
      setSavedReceipt(null);
      setViewClosed(true);
      setBusyStep(null);
    } else {
      setReopenReceipt(null);
      setServerVerification(null);
      setViewClosed(true);
    }
  }, [
    revokedCleared,
    isAuthenticatedOnOrigin,
    normalizedServerUrl,
    sessionToken,
    currentReleaseEpoch,
    abortInflightRequests,
  ]);

  const loadAuthorizedArtifacts = useCallback(async () => {
    if (revokedCleared || !isAuthenticatedOnOrigin || !sessionToken) {
      setAuthorizedArtifacts([]);
      return;
    }
    const req = beginPanelRequest();
    try {
      const res = await fetchDesktopAuthorizedArtifacts({
        serverUrl: normalizedServerUrl,
        sessionToken,
        sessionOrigin,
        abortSignal: req.controller.signal,
      });
      if (!isResponseCurrent(req)) {
        return;
      }
      if (!res.ok) {
        if (res.clearClientCache || res.status === 401) {
          onAuthInvalidated?.(res.message);
        }
        return;
      }
      setAuthorizedArtifacts(res.artifacts);
      if (
        res.artifacts.length > 0 &&
        !res.artifacts.some((a) => a.artifactId === selectedArtifactId)
      ) {
        setSelectedArtifactId(res.artifacts[0]!.artifactId);
      }
    } finally {
      finishPanelRequest(req.controller);
    }
  }, [
    revokedCleared,
    isAuthenticatedOnOrigin,
    sessionToken,
    normalizedServerUrl,
    sessionOrigin,
    selectedArtifactId,
    onAuthInvalidated,
    beginPanelRequest,
    finishPanelRequest,
    isResponseCurrent,
  ]);

  useEffect(() => {
    if (!revokedCleared && isAuthenticatedOnOrigin && backendReachable) {
      void loadAuthorizedArtifacts();
    }
  }, [revokedCleared, isAuthenticatedOnOrigin, backendReachable, loadAuthorizedArtifacts]);

  // Step 1: Fetch real immutable artifact from server, verify SHA-256, and persist file + immutable binding on disk.
  const handleSave = async (): Promise<SavedArtifactReceipt | null> => {
    if (revokedCleared || !isAuthenticatedOnOrigin || !sessionToken) {
      const errObj: SecurityCommandError = {
        code: 'AUTH_REQUIRED_OR_REVOKED',
        message: '当前未认证或已执行 C01 撤权，已禁用导出与保存；请重新登录后重试。',
      };
      setReopenRejection(errObj);
      setViewClosed(true);
      onVerificationUpdate(`导出被拒绝 (Fail-Closed): ${errObj.code}`);
      return null;
    }
    const req = beginPanelRequest();
    setBusyStep('saving');
    setReopenRejection(null);
    try {
      const exportedRes = await fetchDesktopServerArtifactForExport({
        serverUrl: normalizedServerUrl,
        sessionToken,
        sessionOrigin,
        artifactId: selectedArtifactId,
        abortSignal: req.controller.signal,
      });
      if (!isResponseCurrent(req)) {
        return null;
      }

      if (!exportedRes.ok) {
        if (exportedRes.clearClientCache || exportedRes.status === 401) {
          onAuthInvalidated?.(exportedRes.message);
        }
        const errObj: SecurityCommandError = {
          code: exportedRes.code,
          message: exportedRes.message,
        };
        setReopenRejection(errObj);
        setReopenReceipt(null);
        setServerVerification(null);
        setViewClosed(true);
        onVerificationUpdate(`导出被拒绝 (Fail-Closed): ${errObj.code}`);
        return null;
      }

      const exp = exportedRes.exported;
      // Verify generation/auth/epoch STILL valid right before persisting to local disk storage
      if (!isResponseCurrent(req)) {
        return null;
      }
      const receipt = await saveVerifiedArtifact({
        filename: F04_DEFAULT_FILENAME,
        content: exp.contentUtf8,
        expectedSha256: exp.sha256Digest,
        artifactId: exp.artifactId,
        releaseId: exp.releaseId,
        originalReleaseEpoch: exp.originalReleaseEpoch,
        serverReleaseReceiptId: exp.serverReleaseReceiptId,
        boundOrigin: exp.boundOrigin,
      });
      if (!isResponseCurrent(req)) {
        return null;
      }

      setExportedArtifact(exp);
      setSavedReceipt(receipt);
      setReopenReceipt(null);
      setServerVerification(null);
      setViewClosed(false);
      onVerificationUpdate(
        `已绑定落盘 ${receipt.artifact_id} (originalEpoch=${receipt.original_release_epoch}, ${receipt.byte_length} B)`,
      );
      return receipt;
    } catch (err) {
      if (!isResponseCurrent(req)) {
        return null;
      }
      const normalized = normalizeSecurityError(err);
      setReopenRejection(normalized);
      onVerificationUpdate(`落盘失败: ${normalized.code}`);
      return null;
    } finally {
      finishPanelRequest(req.controller);
      if (req.gen === panelGenRef.current) {
        setBusyStep(null);
      }
    }
  };

  // Step 2: Close & purge in-memory preview buffer (disk file + persisted binding remain intact).
  const handleCloseResetView = () => {
    setViewClosed(true);
    setReopenReceipt(null);
    setServerVerification(null);
    setExportedArtifact(null);
  };

  // Step 3: Dual-Gate Reopen Verification (Local Disk SHA-256 + Persisted Original Epoch + Independent Server C01 Check).
  const handleReopenAndVerify = async (): Promise<VerifiedReopenReceipt | null> => {
    if (revokedCleared || !isAuthenticatedOnOrigin || !sessionToken) {
      setViewClosed(true);
      setReopenReceipt(null);
      setServerVerification(null);
      setReopenRejection({
        code: 'AUTH_REQUIRED_OR_REVOKED',
        message: '当前未认证或已撤权，拒绝重开与展示磁盘正文。',
      });
      return null;
    }
    const req = beginPanelRequest();
    setBusyStep('reopening');
    setReopenRejection(null);
    try {
      const result = await reopenAndVerifyBoundArtifact({
        filename: F04_DEFAULT_FILENAME,
        currentReleaseEpoch,
        expectedArtifactId: savedReceipt?.artifact_id ?? selectedArtifactId,
        serverUrl: normalizedServerUrl,
        sessionToken,
        sessionOrigin,
        abortSignal: req.controller.signal,
      });
      // P1-01: Discard late responses if C01 revoke/auth loss/epoch advance occurred while in-flight
      if (!isResponseCurrent(req)) {
        return null;
      }

      if (!result.ok) {
        setViewClosed(true);
        setReopenReceipt(null);
        setServerVerification(null);
        if (result.clearClientCache || result.status === 401) {
          onAuthInvalidated?.(result.message);
        }
        if (
          typeof result.authoritativeServerEpoch === 'number' &&
          result.authoritativeServerEpoch > currentReleaseEpoch
        ) {
          onServerEpochAdvance?.(result.authoritativeServerEpoch);
        }
        const errObj: SecurityCommandError = {
          code: result.code,
          message: result.message,
        };
        setReopenRejection(errObj);
        onVerificationUpdate(`重开核验拒绝 (Fail-Closed): ${errObj.code}`);
        return null;
      }

      if (
        result.localReceipt.original_release_epoch <
          latestContextRef.current.epoch ||
        result.serverVerification.authoritativeServerEpoch <
          latestContextRef.current.epoch
      ) {
        setViewClosed(true);
        setReopenReceipt(null);
        setServerVerification(null);
        return null;
      }

      setViewClosed(false);
      setReopenReceipt(result.localReceipt);
      setServerVerification(result.serverVerification);
      onVerificationUpdate(
        `双端核验通过 ${result.localReceipt.artifact_id} (originalEpoch=${result.localReceipt.original_release_epoch}, SHA-256 ${result.localReceipt.sha256.slice(0, 12)}…)`,
      );
      return result.localReceipt;
    } finally {
      finishPanelRequest(req.controller);
      if (req.gen === panelGenRef.current) {
        setBusyStep(null);
      }
    }
  };

  // Step 4: Negative control — save a probe bound at original_release_epoch=1, then reopen at epoch >= 2 (same bytes!).
  const handleTestStaleDraftRejection = async () => {
    setBusyStep('stale');
    try {
      const staleDigest = await computeSha256Hex(F04_STALE_V1_DRAFT);
      await saveVerifiedArtifact({
        filename: F04_STALE_PROBE_FILENAME,
        content: F04_STALE_V1_DRAFT,
        expectedSha256: staleDigest,
        artifactId: 'art_stale_probe_001',
        releaseId: 'rel_stale_probe_001',
        originalReleaseEpoch: 1,
        serverReleaseReceiptId: 'rcpt_stale_probe_001',
        boundOrigin: normalizedServerUrl,
      });

      // Attempt to reopen the exact same disk bytes after authoritative release epoch advanced >= 2.
      const advancedEpoch = Math.max(2, currentReleaseEpoch + 1);
      await reopenAndVerifyArtifact({
        filename: F04_STALE_PROBE_FILENAME,
        currentReleaseEpoch: advancedEpoch,
        expectedArtifactId: 'art_stale_probe_001',
      });
    } catch (err) {
      const normalized = normalizeSecurityError(err);
      setStaleRejection(normalized);
      onVerificationUpdate(`已阻断旧纪元同字节工件: ${normalized.code}`);
    } finally {
      setBusyStep(null);
    }
  };

  // Step 5: Negative control — path traversal probe.
  const handleTestPathTraversal = async () => {
    setBusyStep('traversal');
    try {
      const digest = await computeSha256Hex('blocked');
      await saveVerifiedArtifact({
        filename: '../etc/passwd',
        content: 'blocked',
        expectedSha256: digest,
        artifactId: 'art_probe_trav_001',
        releaseId: 'rel_probe_trav_001',
        originalReleaseEpoch: 1,
        serverReleaseReceiptId: 'rcpt_probe_trav_001',
        boundOrigin: normalizedServerUrl,
      });
    } catch (err) {
      setTraversalRejection(normalizeSecurityError(err));
    } finally {
      setBusyStep(null);
    }
  };

  const handleRunFullF04Loop = async () => {
    const saved = await handleSave();
    if (saved) {
      handleCloseResetView();
      await handleReopenAndVerify();
    }
    await handleTestStaleDraftRejection();
    await handleTestPathTraversal();
  };

  useEffect(() => {
    if (autoRunVerify && !autoVerifyRanRef.current) {
      autoVerifyRanRef.current = true;
      void handleRunFullF04Loop();
    }
  });

  const activeBoundEpoch =
    reopenReceipt?.original_release_epoch ??
    savedReceipt?.original_release_epoch ??
    exportedArtifact?.originalReleaseEpoch ??
    null;

  const activeBoundDigest =
    reopenReceipt?.sha256 ??
    savedReceipt?.sha256 ??
    exportedArtifact?.sha256Digest ??
    '尚未从服务端拉取并绑定不可变工件';

  return (
    <div className="stack" data-testid="f04-artifact-panel">
      {/* Header Action Bar */}
      <section className="pretty stack" style={{ gap: 10 }}>
        <div className="between wrap">
          <div>
            <div className="h wrap">
              <FileCheck2 size={16} aria-hidden="true" />
              <h3>F04 真纪元绑定保存 · 关闭重开双端核验（本地 SHA-256 + 服务端 C01）</h3>
              <span className={`chip ${isTauriRuntime() ? 'tone-good' : 'tone-info'}`}>
                {isTauriRuntime() ? 'Tauri 2 Native Rust IPC' : 'Web Preview Fallback'}
              </span>
            </div>
            <small>
              目标文件 <code>{F04_DEFAULT_FILENAME}</code> · 当前界面纪元{' '}
              <code>currentReleaseEpoch={currentReleaseEpoch}</code> /{' '}
              <code>policyEpoch={policyEpoch}</code> · 持久化原纪元{' '}
              <code>
                originalReleaseEpoch={activeBoundEpoch ?? '未绑定'}
              </code>
              （禁止自比合成纪元）
            </small>
          </div>
          <div className="h wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn"
              disabled={busyStep !== null || !isAuthenticatedOnOrigin}
              onClick={() => void loadAuthorizedArtifacts()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>刷新授权工件</span>
            </button>
            <button
              type="button"
              className="btn primary"
              data-testid="f04-run-full-loop"
              disabled={busyStep !== null}
              onClick={() => void handleRunFullF04Loop()}
            >
              <Play size={13} aria-hidden="true" />
              <span>一键运行 F04 真纪元闭环核验</span>
            </button>
          </div>
        </div>

        {/* Authoritative Server Artifact Selector */}
        <div className="between wrap" style={{ gap: 8 }}>
          <label className="h wrap" style={{ gap: 6, fontSize: 12 }}>
            <strong>服务端不可变工件：</strong>
            <select
              aria-label="选择服务端不可变工件"
              className="select"
              style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
              value={selectedArtifactId}
              onChange={(e) => setSelectedArtifactId(e.target.value)}
            >
              {!isAuthenticatedOnOrigin || revokedCleared || authorizedArtifacts.length === 0 ? (
                <option value={F04_DEFAULT_ARTIFACT_ID}>
                  {F04_DEFAULT_ARTIFACT_ID}（登录后拉取实时清单）
                </option>
              ) : (
                authorizedArtifacts.map((art) => (
                  <option key={art.artifactId} value={art.artifactId}>
                    {art.artifactId} · {art.releaseId} · v{art.version} ({art.approvalStatus})
                  </option>
                ))
              )}
            </select>
          </label>
          <span
            className={`chip ${isAuthenticatedOnOrigin ? 'tone-good' : 'tone-warn'}`}
            data-testid="f04-server-binding-status"
          >
            {isAuthenticatedOnOrigin
              ? `已连接权威服务 ${normalizedServerUrl}（重开必核 C01 撤权态）`
              : '未完成服务端认证：导出与重开按 Fail-Closed 全部拒绝'}
          </span>
        </div>

        {/* Chinese IME + Focus Restoration Strip */}
        <div className="grid-2">
          <div className="stack" style={{ gap: 6 }}>
            <label htmlFor="f04-chinese-ime-input" style={{ fontSize: 12, fontWeight: 560 }}>
              中文输入法（IME）复核备忘（仅本地输入校验，不改写服务端不可变字节）
            </label>
            <input
              id="f04-chinese-ime-input"
              ref={imeInputRef}
              aria-label="F04 中文复核批注输入框"
              className="input"
              value={imeNote}
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={() => {
                setIsComposing(false);
                setImeEventsCount((c) => c + 1);
              }}
              onChange={(e) => setImeNote(e.target.value)}
            />
            <small>
              IME 组合状态：{isComposing ? '拼音组合中…' : '已提交（就绪）'} · 已记录组合提交{' '}
              {imeEventsCount} 次 · 字符数 {imeNote.length}
            </small>
          </div>

          <div className="stack" style={{ gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 560 }}>
              键盘焦点恢复验证（Cmd+K / Esc · US-004 / F04）
            </span>
            <div className="h wrap">
              <button
                type="button"
                className="btn"
                aria-label="打开 Cmd+K 快捷面板测试焦点恢复"
                onClick={onOpenCommandPalette}
              >
                打开 Cmd+K 弹窗（按 Esc 恢复焦点）
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => imeInputRef.current?.focus()}
              >
                聚焦中文输入框
              </button>
            </div>
            <small>
              最近焦点恢复记录：
              <code>{lastFocusRestored ?? '按 Cmd+K 打开再按 Esc 将自动回到原控件'}</code>
            </small>
          </div>
        </div>
      </section>

      {/* Step Controls */}
      <div className="h wrap" style={{ gap: 8 }}>
        <button
          type="button"
          className="btn primary"
          data-testid="f04-save-btn"
          disabled={busyStep !== null || !isAuthenticatedOnOrigin || revokedCleared}
          onClick={() => void handleSave()}
        >
          <Save size={13} aria-hidden="true" />
          <span>1. 从服务端拉取并绑定保存到沙箱</span>
        </button>
        <button
          type="button"
          className="btn"
          data-testid="f04-close-btn"
          disabled={busyStep !== null}
          onClick={handleCloseResetView}
        >
          <EyeOff size={13} aria-hidden="true" />
          <span>2. 关闭并清空内存预览</span>
        </button>
        <button
          type="button"
          className="btn"
          data-testid="f04-reopen-btn"
          disabled={busyStep !== null}
          onClick={() => void handleReopenAndVerify()}
        >
          <FolderOpen size={13} aria-hidden="true" />
          <span>3. 重开核验（本地 SHA-256 + 服务端 C01）</span>
        </button>
        <button
          type="button"
          className="btn danger"
          data-testid="f04-stale-probe-btn"
          disabled={busyStep !== null}
          onClick={() => void handleTestStaleDraftRejection()}
        >
          <ShieldX size={13} aria-hidden="true" />
          <span>4. 验证同字节旧纪元拒绝 (originalEpoch=1)</span>
        </button>
        <button
          type="button"
          className="btn danger"
          data-testid="f04-traversal-probe-btn"
          disabled={busyStep !== null}
          onClick={() => void handleTestPathTraversal()}
        >
          <ShieldAlert size={13} aria-hidden="true" />
          <span>5. 验证路径穿越拦截 (../etc/passwd)</span>
        </button>
      </div>

      {/* Deterministic Rust + Server Receipts & Fail-Closed Rejections */}
      <div className="grid-2">
        <section className="tile stack" style={{ gap: 6, padding: '10px 13px' }}>
          <h3>不可变绑定保存与双端重开回执</h3>
          {savedReceipt || reopenReceipt ? (
            <div
              className="notice good"
              data-testid="f04-verified-receipt"
              style={{ flexDirection: 'column', gap: 3, padding: '8px 10px' }}
            >
              <div className="h wrap">
                <CheckCircle2 size={14} aria-hidden="true" />
                <strong>
                  {reopenReceipt && serverVerification
                    ? `本地磁盘 SHA-256 + 服务端 C01 双端核验通过 (${reopenReceipt.byte_length} B)`
                    : `已持久化不可变绑定落盘 (${savedReceipt?.byte_length} B · 待重开双端核验)`}
                </strong>
              </div>
              <small className="mono" style={{ color: 'inherit', wordBreak: 'break-all' }}>
                artifactId: {(reopenReceipt ?? savedReceipt)!.artifact_id} · releaseId:{' '}
                {(reopenReceipt ?? savedReceipt)!.release_id}
              </small>
              <small className="mono" style={{ color: 'inherit', wordBreak: 'break-all' }}>
                originalReleaseEpoch: {(reopenReceipt ?? savedReceipt)!.original_release_epoch}
                {serverVerification
                  ? ` · serverEpoch: ${serverVerification.authoritativeServerEpoch} (control=${serverVerification.serverControlEpoch}, policy=${serverVerification.serverPolicyEpoch})`
                  : ''}
              </small>
              <small className="mono" style={{ color: 'inherit', wordBreak: 'break-all' }}>
                SHA-256: {(reopenReceipt ?? savedReceipt)!.sha256}
              </small>
              <small className="mono" style={{ color: 'inherit', wordBreak: 'break-all' }}>
                path: {(reopenReceipt ?? savedReceipt)!.absolute_path}
              </small>
            </div>
          ) : (
            <small>
              尚未绑定导出文件；请先完成服务端凭证登录，再点击「1. 从服务端拉取并绑定保存到沙箱」。
            </small>
          )}
        </section>

        <section className="tile stack" style={{ gap: 6, padding: '10px 13px' }}>
          <h3>Fail-Closed 阻断证明（撤权 / 篡改 / 旧纪元 / 越界）</h3>
          {reopenRejection && (
            <div
              className="notice bad"
              role="alert"
              data-testid="f04-reopen-rejection"
              style={{ flexDirection: 'column', gap: 2, padding: '8px 10px' }}
            >
              <div className="h">
                <ShieldX size={14} aria-hidden="true" />
                <strong>双端核验已拒绝 · {reopenRejection.code}</strong>
              </div>
              <span style={{ fontSize: 11.5 }}>{reopenRejection.message}</span>
            </div>
          )}

          {staleRejection ? (
            <div
              className="notice bad"
              role="alert"
              data-testid="f04-stale-rejection"
              style={{ flexDirection: 'column', gap: 2, padding: '8px 10px' }}
            >
              <div className="h">
                <ShieldX size={14} aria-hidden="true" />
                <strong>同字节旧纪元已拦截 · {staleRejection.code}</strong>
              </div>
              <span style={{ fontSize: 11.5 }}>{staleRejection.message}</span>
            </div>
          ) : (
            !reopenRejection && (
              <small>
                点击「4. 验证同字节旧纪元拒绝」可实测 Rust 基于持久化绑定拒绝过期原纪元并返回 STALE_DRAFT_REJECTED。
              </small>
            )
          )}

          {traversalRejection && (
            <div
              className="notice bad"
              role="alert"
              data-testid="f04-traversal-rejection"
              style={{ flexDirection: 'column', gap: 2, padding: '7px 10px' }}
            >
              <div className="h">
                <ShieldAlert size={13} aria-hidden="true" />
                <strong>越界路径已拦截 · {traversalRejection.code}</strong>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Immutable Provenance Summary + Real Reopened Content Preview */}
      <div className="grid-2">
        <section className="tile stack" style={{ gap: 7, padding: '12px 14px' }}>
          <div className="between">
            <h3>不可变绑定凭证（.f04-bindings 持久化摘要）</h3>
            <span className={`chip ${activeBoundEpoch ? 'tone-good' : 'tone-warn'}`}>
              {activeBoundEpoch ? `已锁定 originalEpoch=${activeBoundEpoch}` : '未绑定'}
            </span>
          </div>
          <div className="diff-box">
            <div className="diff-line ctx">
              artifactId: {(reopenReceipt ?? savedReceipt)?.artifact_id ?? selectedArtifactId}
            </div>
            <div className="diff-line ctx">
              releaseId: {(reopenReceipt ?? savedReceipt)?.release_id ?? '待服务端签发'}
            </div>
            <div className="diff-line ctx">
              receiptId:{' '}
              {(reopenReceipt ?? savedReceipt)?.server_release_receipt_id ?? '待服务端签发'}
            </div>
            <div className="diff-line add">
              originalReleaseEpoch: {activeBoundEpoch ?? '未绑定（严禁自比 currentReleaseEpoch）'}
            </div>
            <div className="diff-line del">
              - 旧版漏洞已根除：不再以 currentReleaseEpoch 自比合成内容
            </div>
          </div>
          <small className="mono" style={{ wordBreak: 'break-all' }}>
            绑定 SHA-256：{activeBoundDigest}
          </small>
        </section>

        <section className="tile stack" style={{ gap: 7, padding: '12px 14px' }}>
          <div className="between">
            <h3>受控文件预览（仅双端核验通过后释放正文）</h3>
            {isAuthenticatedOnOrigin &&
            !revokedCleared &&
            reopenReceipt &&
            serverVerification &&
            reopenReceipt.original_release_epoch >= currentReleaseEpoch &&
            serverVerification.authoritativeServerEpoch >= currentReleaseEpoch ? (
              <span className="chip tone-good">本地 SHA-256 + 服务端 C01 双重通过</span>
            ) : viewClosed ? (
              <span className="chip tone-warn">视图已锁闭 · 未放行磁盘正文</span>
            ) : (
              <span className="chip tone-info">已绑定落盘 · 待关闭重开双端核验</span>
            )}
          </div>
          {isAuthenticatedOnOrigin &&
          !revokedCleared &&
          reopenReceipt &&
          serverVerification &&
          reopenReceipt.original_release_epoch >= currentReleaseEpoch &&
          serverVerification.authoritativeServerEpoch >= currentReleaseEpoch ? (
            <div
              className="code-block"
              data-testid="f04-reopened-content"
              style={{ maxHeight: 150, overflowY: 'auto' }}
            >
              {reopenReceipt.content}
            </div>
          ) : (
            <div
              className="notice soft"
              data-testid="f04-locked-preview"
              style={{ minHeight: 110, alignItems: 'center', justifyContent: 'center' }}
            >
              <span>
                {reopenRejection
                  ? `已按 Fail-Closed 拒绝打开内容（${reopenRejection.code}）：未通过本地 SHA-256 或服务端 C01 纪元校验前严禁展示正文。`
                  : '内存预览已锁闭。点击「3. 重开核验（本地 SHA-256 + 服务端 C01）」并在本地与服务端双重校验通过后方可展示磁盘正文。'}
              </span>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
