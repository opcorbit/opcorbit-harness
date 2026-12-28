import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  EyeOff,
  FileCheck2,
  FolderOpen,
  Play,
  Save,
  ShieldAlert,
  ShieldX,
} from 'lucide-react';
import {
  F04_DEFAULT_FILENAME,
  F04_STALE_V1_DRAFT,
  buildF04ApprovedV2Content,
} from '../data/syntheticFixtures';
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
  lastFocusRestored: string | null;
  autoRunVerify?: boolean;
  onOpenCommandPalette: () => void;
  onVerificationUpdate: (summary: string) => void;
}

export function F04ArtifactPanel({
  currentReleaseEpoch,
  lastFocusRestored,
  autoRunVerify = false,
  onOpenCommandPalette,
  onVerificationUpdate,
}: F04ArtifactPanelProps) {
  const [imeNote, setImeNote] = useState(
    '【内部复核意见】已核对合成商机A单页内容，无未核实报价与吞吐承诺，同意内部沙箱保存（epoch 2）。',
  );
  const [isComposing, setIsComposing] = useState(false);
  const [imeEventsCount, setImeEventsCount] = useState(0);

  const [expectedSha256, setExpectedSha256] = useState<string>('计算中…');
  const [viewClosed, setViewClosed] = useState(false);
  const [savedReceipt, setSavedReceipt] = useState<SavedArtifactReceipt | null>(null);
  const [reopenReceipt, setReopenReceipt] = useState<VerifiedReopenReceipt | null>(null);
  const [staleRejection, setStaleRejection] = useState<SecurityCommandError | null>(null);
  const [traversalRejection, setTraversalRejection] = useState<SecurityCommandError | null>(null);
  const [busyStep, setBusyStep] = useState<string | null>(null);

  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const autoVerifyRanRef = useRef(false);

  const artifactEpoch = currentReleaseEpoch;
  const approvedContent = buildF04ApprovedV2Content(imeNote);

  useEffect(() => {
    let cancelled = false;
    computeSha256Hex(approvedContent).then((digest) => {
      if (!cancelled) setExpectedSha256(digest);
    });
    return () => {
      cancelled = true;
    };
  }, [approvedContent]);

  const handleSave = async () => {
    setBusyStep('saving');
    try {
      const digest = await computeSha256Hex(approvedContent);
      setExpectedSha256(digest);
      const receipt = await saveVerifiedArtifact(F04_DEFAULT_FILENAME, approvedContent, digest);
      setSavedReceipt(receipt);
      setReopenReceipt(null);
      setViewClosed(false);
      onVerificationUpdate(`已保存 ${receipt.filename} (${receipt.byte_length} B)`);
      return receipt;
    } finally {
      setBusyStep(null);
    }
  };

  const handleCloseResetView = () => {
    setViewClosed(true);
    setReopenReceipt(null);
  };

  const handleReopenAndVerify = async (overrideDigest?: string) => {
    setBusyStep('reopening');
    try {
      const digest = overrideDigest ?? (await computeSha256Hex(approvedContent));
      const receipt = await reopenAndVerifyArtifact(
        F04_DEFAULT_FILENAME,
        digest,
        currentReleaseEpoch,
        artifactEpoch,
      );
      setViewClosed(false);
      setReopenReceipt(receipt);
      onVerificationUpdate(`重开 SHA-256 逐字节匹配 (${receipt.sha256.slice(0, 12)}…)`);
      return receipt;
    } catch (err) {
      const normalized = normalizeSecurityError(err);
      setStaleRejection(normalized);
      return null;
    } finally {
      setBusyStep(null);
    }
  };

  const handleTestStaleDraftRejection = async () => {
    setBusyStep('stale');
    try {
      const staleDigest = await computeSha256Hex(F04_STALE_V1_DRAFT);
      const staleEpoch = Math.max(0, currentReleaseEpoch - 1);
      await reopenAndVerifyArtifact(
        F04_DEFAULT_FILENAME,
        staleDigest,
        currentReleaseEpoch,
        staleEpoch,
      );
    } catch (err) {
      const normalized = normalizeSecurityError(err);
      setStaleRejection(normalized);
      onVerificationUpdate(`已拒绝旧稿: ${normalized.code}`);
    } finally {
      setBusyStep(null);
    }
  };

  const handleTestPathTraversal = async () => {
    setBusyStep('traversal');
    try {
      const digest = await computeSha256Hex('blocked');
      await saveVerifiedArtifact('../etc/passwd', 'blocked', digest);
    } catch (err) {
      setTraversalRejection(normalizeSecurityError(err));
    } finally {
      setBusyStep(null);
    }
  };

  const handleRunFullF04Loop = async () => {
    const saved = await handleSave();
    setViewClosed(true);
    await handleReopenAndVerify(saved.sha256);
    await handleTestStaleDraftRejection();
    await handleTestPathTraversal();
  };

  useEffect(() => {
    if (autoRunVerify && !autoVerifyRanRef.current) {
      autoVerifyRanRef.current = true;
      void handleRunFullF04Loop();
    }
  });

  return (
    <div className="stack" data-testid="f04-artifact-panel">
      {/* Header Action Bar */}
      <section className="pretty stack" style={{ gap: 10 }}>
        <div className="between wrap">
          <div>
            <div className="h wrap">
              <FileCheck2 size={16} aria-hidden="true" />
              <h3>F04 交付件受控保存 · 关闭重开字节摘要核验 · 旧稿拒绝</h3>
              <span className={`chip ${isTauriRuntime() ? 'tone-good' : 'tone-info'}`}>
                {isTauriRuntime() ? 'Tauri 2 Native Rust IPC' : 'Web Preview Fallback'}
              </span>
            </div>
            <small>
              目标文件 <code>{F04_DEFAULT_FILENAME}</code> · 当前权威纪元{' '}
              <code>current_release_epoch={currentReleaseEpoch}</code> · 沙箱目录隔离（禁止{' '}
              <code>..</code> 与符号链接）
            </small>
          </div>
          <button
            type="button"
            className="btn primary"
            data-testid="f04-run-full-loop"
            disabled={busyStep !== null}
            onClick={handleRunFullF04Loop}
          >
            <Play size={13} aria-hidden="true" />
            <span>一键运行 F04 完整闭环核验</span>
          </button>
        </div>

        {/* Chinese IME + Focus Restoration Strip */}
        <div className="grid-2">
          <div className="stack" style={{ gap: 6 }}>
            <label htmlFor="f04-chinese-ime-input" style={{ fontSize: 12, fontWeight: 560 }}>
              中文输入法（IME）与批注核验输入框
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
          disabled={busyStep !== null}
          onClick={handleSave}
        >
          <Save size={13} aria-hidden="true" />
          <span>1. 受控保存到沙箱</span>
        </button>
        <button
          type="button"
          className="btn"
          disabled={busyStep !== null}
          onClick={handleCloseResetView}
        >
          <EyeOff size={13} aria-hidden="true" />
          <span>2. 关闭并清空内存预览</span>
        </button>
        <button
          type="button"
          className="btn"
          disabled={busyStep !== null}
          onClick={() => handleReopenAndVerify()}
        >
          <FolderOpen size={13} aria-hidden="true" />
          <span>3. 从磁盘重开并校验 SHA-256</span>
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={busyStep !== null}
          onClick={handleTestStaleDraftRejection}
        >
          <ShieldX size={13} aria-hidden="true" />
          <span>4. 验证旧稿拒绝 (epoch 1 &lt; {currentReleaseEpoch})</span>
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={busyStep !== null}
          onClick={handleTestPathTraversal}
        >
          <ShieldAlert size={13} aria-hidden="true" />
          <span>5. 验证路径穿越拦截 (../etc/passwd)</span>
        </button>
      </div>

      {/* Deterministic Rust Receipts & Rejections (above the fold for immediate F04 auditability) */}
      <div className="grid-2">
        <section className="tile stack" style={{ gap: 6, padding: '10px 13px' }}>
          <h3>沙箱保存与重开逐字节核验回执</h3>
          {savedReceipt || reopenReceipt ? (
            <div className="notice good" style={{ flexDirection: 'column', gap: 3, padding: '8px 10px' }}>
              <div className="h wrap">
                <CheckCircle2 size={14} aria-hidden="true" />
                <strong>
                  {reopenReceipt
                    ? `保存并重开逐字节 SHA-256 匹配 (byte_exact_match=true · ${reopenReceipt.byte_length} B)`
                    : `save_verified_artifact 落盘成功 (${savedReceipt?.byte_length} B)`}
                </strong>
              </div>
              <small className="mono" style={{ color: 'inherit', wordBreak: 'break-all' }}>
                SHA-256: {(reopenReceipt ?? savedReceipt)!.sha256}
              </small>
              <small className="mono" style={{ color: 'inherit', wordBreak: 'break-all' }}>
                path: {(reopenReceipt ?? savedReceipt)!.absolute_path}
              </small>
            </div>
          ) : (
            <small>尚未保存文件；点击上方「1. 受控保存到沙箱」或「一键运行 F04 完整闭环核验」。</small>
          )}
        </section>

        <section className="tile stack" style={{ gap: 6, padding: '10px 13px' }}>
          <h3>旧稿 / 撤权稿与路径穿越阻断证明</h3>
          {staleRejection ? (
            <div className="notice bad" role="alert" style={{ flexDirection: 'column', gap: 2, padding: '8px 10px' }}>
              <div className="h">
                <ShieldX size={14} aria-hidden="true" />
                <strong>
                  旧稿已拦截 · {staleRejection.code}
                </strong>
              </div>
              <span style={{ fontSize: 11.5 }}>{staleRejection.message}</span>
            </div>
          ) : (
            <small>点击「4. 验证旧稿拒绝」可实测 Rust 拒绝过期纪元草稿返回 STALE_DRAFT_REJECTED。</small>
          )}

          {traversalRejection && (
            <div className="notice bad" role="alert" style={{ flexDirection: 'column', gap: 2, padding: '7px 10px' }}>
              <div className="h">
                <ShieldAlert size={13} aria-hidden="true" />
                <strong>越界路径已拦截 · {traversalRejection.code}</strong>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* File Diff + Preview */}
      <div className="grid-2">
        <section className="tile stack" style={{ gap: 7, padding: '12px 14px' }}>
          <div className="between">
            <h3>版本对照 Diff（旧稿 v1 → 核准稿 v2）</h3>
            <span className="chip tone-warn">v1 已作废</span>
          </div>
          <div className="diff-box">
            <div className="diff-line del">- # 合成商机 A 品牌单页（旧稿 v1 · epoch 1 · 已作废）</div>
            <div className="diff-line del">- releaseId: rel_alpha_visible_001 (artifact_epoch: 1)</div>
            <div className="diff-line add">+ # 合成商机 A · 内部品牌单页（核准稿 v2 · epoch {artifactEpoch}）</div>
            <div className="diff-line add">+ 交付范围：不含未签认报价、客户隐私及未实测并发承诺</div>
            <div className="diff-line add">+ 中文复核批注：{imeNote}</div>
          </div>
          <small className="mono" style={{ wordBreak: 'break-all' }}>
            预期 SHA-256：{expectedSha256}
          </small>
        </section>

        <section className="tile stack" style={{ gap: 7, padding: '12px 14px' }}>
          <div className="between">
            <h3>实时文件预览（磁盘重开态）</h3>
            {viewClosed ? (
              <span className="chip tone-warn">视图已关闭 · 内存缓冲已清空</span>
            ) : reopenReceipt ? (
              <span className="chip tone-good">磁盘重开校验通过 · 逐字节一致</span>
            ) : (
              <span className="chip tone-info">待写盘核验</span>
            )}
          </div>
          {viewClosed ? (
            <div className="notice soft" style={{ minHeight: 110, alignItems: 'center', justifyContent: 'center' }}>
              <span>已模拟关闭并重置预览视图，内存内容已释放。请点击「3. 从磁盘重开并校验 SHA-256」重新从沙箱目录读取。</span>
            </div>
          ) : (
            <div className="code-block" style={{ maxHeight: 130, overflowY: 'auto' }}>
              {reopenReceipt ? reopenReceipt.content : approvedContent}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
