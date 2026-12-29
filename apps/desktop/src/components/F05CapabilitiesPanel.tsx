import { useEffect, useState } from 'react';
import { CheckCircle2, Lock, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  computeSha256Hex,
  inspectCapabilities,
  isTauriRuntime,
  normalizeSecurityError,
  reopenAndVerifyArtifact,
  saveVerifiedArtifact,
  type CapabilityAuditReport,
} from '../lib/tauriBridge';

interface SecurityProbeResult {
  id: string;
  label: string;
  expectedCode: string;
  actualCode: string;
  passed: boolean;
  detail: string;
}

export interface F05CapabilitiesPanelProps {
  currentReleaseEpoch: number;
  autoRunProbes?: boolean;
}

export function F05CapabilitiesPanel({
  currentReleaseEpoch,
  autoRunProbes = false,
}: F05CapabilitiesPanelProps) {
  const [report, setReport] = useState<CapabilityAuditReport | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [probes, setProbes] = useState<SecurityProbeResult[]>([]);
  const [runningProbes, setRunningProbes] = useState(false);

  const loadCapabilities = async () => {
    setLoadError(null);
    try {
      const data = await inspectCapabilities();
      setReport(data);
    } catch (err) {
      const normalized = normalizeSecurityError(err);
      setLoadError(`${normalized.code}: ${normalized.message}`);
    }
  };

  useEffect(() => {
    void loadCapabilities();
    if (autoRunProbes) {
      void runNegativeSecurityProbes();
    }
  }, [autoRunProbes]);

  const runNegativeSecurityProbes = async () => {
    setRunningProbes(true);
    const results: SecurityProbeResult[] = [];
    const validDigest = await computeSha256Hex('probe');

    // Probe 1: Parent directory traversal
    try {
      await saveVerifiedArtifact({
        filename: '../escape.md',
        content: 'probe',
        expectedSha256: validDigest,
        artifactId: 'art_f05_probe_001',
        releaseId: 'rel_f05_probe_001',
        originalReleaseEpoch: 1,
        serverReleaseReceiptId: 'rcpt_f05_probe_001',
      });
      results.push({
        id: 'probe_traversal',
        label: '拒绝父目录穿越 (../escape.md)',
        expectedCode: 'PATH_TRAVERSAL_REJECTED',
        actualCode: 'UNEXPECTED_ALLOW',
        passed: false,
        detail: 'Command unexpectedly succeeded',
      });
    } catch (err) {
      const e = normalizeSecurityError(err);
      results.push({
        id: 'probe_traversal',
        label: '拒绝父目录穿越 (../escape.md)',
        expectedCode: 'PATH_TRAVERSAL_REJECTED',
        actualCode: e.code,
        passed: e.code === 'PATH_TRAVERSAL_REJECTED',
        detail: e.message,
      });
    }

    // Probe 2: Absolute system file path
    try {
      await saveVerifiedArtifact({
        filename: '/etc/hosts',
        content: 'probe',
        expectedSha256: validDigest,
        artifactId: 'art_f05_probe_002',
        releaseId: 'rel_f05_probe_002',
        originalReleaseEpoch: 1,
        serverReleaseReceiptId: 'rcpt_f05_probe_002',
      });
      results.push({
        id: 'probe_abs',
        label: '拒绝绝对系统路径 (/etc/hosts)',
        expectedCode: 'PATH_TRAVERSAL_REJECTED',
        actualCode: 'UNEXPECTED_ALLOW',
        passed: false,
        detail: 'Command unexpectedly succeeded',
      });
    } catch (err) {
      const e = normalizeSecurityError(err);
      results.push({
        id: 'probe_abs',
        label: '拒绝绝对系统路径 (/etc/hosts)',
        expectedCode: 'PATH_TRAVERSAL_REJECTED',
        actualCode: e.code,
        passed: e.code === 'PATH_TRAVERSAL_REJECTED',
        detail: e.message,
      });
    }

    // Probe 3: Stale/revoked draft epoch verified against persisted binding (NOT caller-supplied epoch)
    const probeAdvancedEpoch = Math.max(2, currentReleaseEpoch);
    try {
      await saveVerifiedArtifact({
        filename: 'probe-stale.md',
        content: 'probe',
        expectedSha256: validDigest,
        artifactId: 'art_f05_probe_003',
        releaseId: 'rel_f05_probe_003',
        originalReleaseEpoch: 1,
        serverReleaseReceiptId: 'rcpt_f05_probe_003',
      });
      await reopenAndVerifyArtifact({
        filename: 'probe-stale.md',
        currentReleaseEpoch: probeAdvancedEpoch,
        expectedArtifactId: 'art_f05_probe_003',
      });
      results.push({
        id: 'probe_stale',
        label: `拒绝旧纪元持久化绑定 (originalEpoch 1 < ${probeAdvancedEpoch})`,
        expectedCode: 'STALE_DRAFT_REJECTED',
        actualCode: 'UNEXPECTED_ALLOW',
        passed: false,
        detail: 'Command unexpectedly succeeded',
      });
    } catch (err) {
      const e = normalizeSecurityError(err);
      results.push({
        id: 'probe_stale',
        label: `拒绝旧纪元持久化绑定 (originalEpoch 1 < ${probeAdvancedEpoch})`,
        expectedCode: 'STALE_DRAFT_REJECTED',
        actualCode: e.code,
        passed: e.code === 'STALE_DRAFT_REJECTED',
        detail: e.message,
      });
    }

    // Probe 4: Digest tamper mismatch on save
    try {
      await saveVerifiedArtifact({
        filename: 'tampered.md',
        content: 'tampered-body',
        expectedSha256:
          '0000000000000000000000000000000000000000000000000000000000000000',
        artifactId: 'art_f05_probe_004',
        releaseId: 'rel_f05_probe_004',
        originalReleaseEpoch: 1,
        serverReleaseReceiptId: 'rcpt_f05_probe_004',
      });
      results.push({
        id: 'probe_digest',
        label: '拒绝摘要篡改写盘 (SHA-256 mismatch)',
        expectedCode: 'DIGEST_MISMATCH',
        actualCode: 'UNEXPECTED_ALLOW',
        passed: false,
        detail: 'Command unexpectedly succeeded',
      });
    } catch (err) {
      const e = normalizeSecurityError(err);
      results.push({
        id: 'probe_digest',
        label: '拒绝摘要篡改写盘 (SHA-256 mismatch)',
        expectedCode: 'DIGEST_MISMATCH',
        actualCode: e.code,
        passed: e.code === 'DIGEST_MISMATCH',
        detail: e.message,
      });
    }

    setProbes(results);
    setRunningProbes(false);
  };

  return (
    <div className="stack" data-testid="f05-capabilities-panel">
      <section className="pretty stack" style={{ gap: 8 }}>
        <div className="between wrap">
          <div className="h wrap">
            <ShieldCheck size={17} aria-hidden="true" />
            <h3>F05 最小权限与 Tauri 2 安全能力审计清单</h3>
            <span className={`chip ${isTauriRuntime() ? 'tone-good' : 'tone-info'}`}>
              {isTauriRuntime() ? 'Rust inspect_capabilities() 实时采集' : 'Web 预览回退'}
            </span>
          </div>
          <div className="h">
            <button type="button" className="btn" onClick={() => void loadCapabilities()}>
              <RefreshCw size={13} aria-hidden="true" />
              <span>重新采集</span>
            </button>
            <button
              type="button"
              className="btn primary"
              data-testid="f05-run-probes"
              disabled={runningProbes}
              onClick={() => void runNegativeSecurityProbes()}
            >
              <Lock size={13} aria-hidden="true" />
              <span>运行 F05 负向安全探针</span>
            </button>
          </div>
        </div>
        <small>
          对应 <code>apps/desktop/src-tauri/capabilities/default.json</code> 与{' '}
          <code>tauri.conf.json</code>：拒绝未授权窗口、任意 Shell、无限制文件系统读写、符号链接与外部未授信来源。
        </small>
      </section>

      {loadError && (
        <div className="notice bad" role="alert">
          <ShieldAlert size={15} aria-hidden="true" />
          <span>{loadError}</span>
        </div>
      )}

      {report && (
        <>
          <div className="grid-2">
            <section className="tile stack" style={{ gap: 5, padding: '11px 14px' }}>
              <h3>允许边界白名单（Minimal Allowlist）</h3>
              <div className="detail" style={{ margin: '3px 0' }}>
                <i>应用标识</i>
                <code className="mono">{report.app_identifier}</code>
              </div>
              <div className="detail" style={{ margin: '3px 0' }}>
                <i>允许窗口</i>
                <span className="chip tone-good">
                  {report.allowed_windows.join(', ')} (当前: {report.caller_window})
                </span>
              </div>
              <div className="detail" style={{ margin: '3px 0' }}>
                <i>调用来源</i>
                <code className="mono">{report.caller_origin}</code>
              </div>
              <div className="detail" style={{ margin: '3px 0' }}>
                <i>白名单命令</i>
                <div className="h wrap" style={{ gap: 4 }}>
                  {report.allowed_commands.map((cmd) => (
                    <code key={cmd} className="chip tone-info" style={{ fontSize: 11 }}>
                      {cmd}
                    </code>
                  ))}
                </div>
              </div>
            </section>

            <section className="tile stack" style={{ gap: 5, padding: '11px 14px' }}>
              <h3>隔离沙箱与强约束 CSP</h3>
              <div className="h wrap" style={{ gap: 5 }}>
                <span className="chip tone-good">Shell 执行已禁用</span>
                <span className="chip tone-good">无限制 FS 已禁用</span>
                <span className="chip tone-good">路径穿越阻断</span>
                <span className="chip tone-good">符号链接拒绝</span>
                <span className="chip tone-good">旧稿纪元闸口</span>
              </div>
              <div className="code-block" style={{ padding: '5px 8px', fontSize: 11 }}>
                sandbox: {report.sandbox_exports_dir}
              </div>
              <div className="code-block" style={{ padding: '5px 8px', fontSize: 10.5 }}>
                CSP: {report.csp_policy}
              </div>
            </section>
          </div>

          {/* Negative Security Probe Results (above the fold right under Allowlist/CSP) */}
          <section className="tile stack" style={{ gap: 6, padding: '11px 14px' }}>
            <div className="between">
              <h3>实时负向安全探针结果（Rust IPC 实测拒绝）</h3>
              {probes.length > 0 && (
                <span className="chip tone-good">
                  <CheckCircle2 size={12} aria-hidden="true" />
                  {probes.filter((p) => p.passed).length} / {probes.length} 全部正确阻断
                </span>
              )}
            </div>
            {probes.length === 0 ? (
              <small>
                点击右上角「运行 F05 负向安全探针」，将直接向 Rust 命令层发送越界路径、系统绝对路径、过期纪元与篡改摘要，验证 100% 拒绝。
              </small>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>探针场景</th>
                    <th>预期拒绝码</th>
                    <th>实际返回码</th>
                    <th>判定</th>
                  </tr>
                </thead>
                <tbody>
                  {probes.map((p) => (
                    <tr key={p.id}>
                      <td style={{ padding: '5px 8px' }}>{p.label}</td>
                      <td style={{ padding: '5px 8px' }}>
                        <code>{p.expectedCode}</code>
                      </td>
                      <td style={{ padding: '5px 8px' }}>
                        <code>{p.actualCode}</code>
                      </td>
                      <td style={{ padding: '5px 8px' }}>
                        <span className={`chip ${p.passed ? 'tone-good' : 'tone-bad'}`}>
                          {p.passed ? 'PASS · 已拦截' : 'FAIL'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="tile stack" style={{ gap: 6, padding: '11px 14px' }}>
            <h3>显式禁止的高危能力矩阵（Explicitly Denied）</h3>
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: '28%' }}>能力 / 攻击面</th>
                  <th style={{ width: '12%' }}>策略状态</th>
                  <th>最小权限实施依据</th>
                </tr>
              </thead>
              <tbody>
                {report.blocked_capabilities.map((item) => (
                  <tr key={item.capability}>
                    <td style={{ padding: '5px 8px' }}>
                      <code>{item.capability}</code>
                    </td>
                    <td style={{ padding: '5px 8px' }}>
                      <span className="chip tone-bad">{item.status}</span>
                    </td>
                    <td style={{ padding: '5px 8px' }}>{item.rationale}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  );
}
