import { ShieldAlert } from 'lucide-react';
import {
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
} from '../data/syntheticFixtures';

export interface InternalSelfUseBannerProps {
  executionMode: ExecutionMode;
  pendingMode: ExecutionMode | null;
  switching?: boolean;
  /** Disables mode-switch controls during in-flight login or abnormal split-brain lock requiring re-login (P1-02a/b). */
  disabled?: boolean;
  onRequestModeChange: (nextMode: ExecutionMode) => void;
  onConfirmModeChange: () => void;
  onCancelModeChange: () => void;
}

const MODE_LABELS: Record<ExecutionMode, string> = {
  byos_internal_self_use: '内部自用 (agy / Codex)',
  byok: '企业 BYOK（正式通道）',
  n1x_vllm: '私有化 N1X vLLM（正式通道）',
};

export function InternalSelfUseBanner({
  executionMode,
  pendingMode,
  switching = false,
  disabled = false,
  onRequestModeChange,
  onConfirmModeChange,
  onCancelModeChange,
}: InternalSelfUseBannerProps) {
  const isSelfUse = executionMode === 'byos_internal_self_use';
  const controlsDisabled = switching || disabled;

  return (
    <>
      <div
        className={`self-use-banner${isSelfUse ? '' : ' formal'}`}
        role="status"
        aria-live="polite"
        data-testid="internal-self-use-banner"
        data-execution-mode={executionMode}
      >
        <div className="self-use-banner-copy">
          <span className={`chip ${isSelfUse ? 'tone-warn' : 'tone-good'}`}>
            {MODE_LABELS[executionMode]}
          </span>
          <span
            className="self-use-verbatim-text"
            data-testid={isSelfUse ? 'byos-verbatim-notice' : 'formal-channel-notice'}
          >
            {isSelfUse
              ? INTERNAL_SELF_USE_NOTICE
              : '正式受控通道已启用：原始供应商采集（G02）与逐次撤权闸口（C01）保持完整激活；切换通道须显式再授权并新建运行。'}
          </span>
        </div>

        <label className="h" style={{ gap: 6, fontSize: 12, flex: 'none' }}>
          <span>运行路径</span>
          <select
            aria-label="运行路径选择"
            className="select"
            disabled={controlsDisabled}
            value={pendingMode ?? executionMode}
            onChange={(e) => onRequestModeChange(e.target.value as ExecutionMode)}
            style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
          >
            <option value="byos_internal_self_use">内部自用 · agy / Codex</option>
            <option value="byok">正式企业 · BYOK</option>
            <option value="n1x_vllm">正式私有化 · N1X vLLM</option>
          </select>
        </label>
      </div>

      {pendingMode !== null && (
        <div
          className="notice warn self-use-reauth-dialog"
          role="alertdialog"
          aria-label="运行路径切换显式再授权确认"
          data-testid="execution-mode-reauth-dialog"
        >
          <ShieldAlert size={16} aria-hidden="true" style={{ flex: 'none', marginTop: 2 }} />
          <div className="grow">
            <strong>切换运行路径须显式再授权并新建运行（禁止静默切换）</strong>
            <div style={{ marginTop: 2 }}>
              当前保持 <code>{executionMode}</code> 不变；确认后将记录切换审计并切换至{' '}
              <code>{pendingMode}</code>，未完成会话不会静默回落或混跑。
            </div>
          </div>
          <div className="h" style={{ gap: 6, flex: 'none' }}>
            <button
              type="button"
              className="btn"
              disabled={controlsDisabled}
              onClick={onCancelModeChange}
            >
              取消并保留原路径
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={controlsDisabled}
              onClick={onConfirmModeChange}
            >
              {switching ? '切换中…' : '确认再授权并切换'}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
