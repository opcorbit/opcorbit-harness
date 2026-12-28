'use client';

import {
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
} from '@contracts/identity';
import { Badge } from './Badge';

export interface InternalSelfUseBannerProps {
  executionMode: ExecutionMode;
  onSelectMode?: (nextMode: ExecutionMode) => void;
  stickyTop?: boolean;
}

const MODE_LABELS: Record<ExecutionMode, string> = {
  byos_internal_self_use: '内部自用 (agy / Codex)',
  byok: '企业 BYOK（正式通道）',
  n1x_vllm: '私有化 N1X vLLM（正式通道）',
};

export function InternalSelfUseBanner({
  executionMode,
  onSelectMode,
  stickyTop = false,
}: InternalSelfUseBannerProps) {
  return (
    <div
      className="self-use-banner"
      role="status"
      aria-live="polite"
      data-execution-mode={executionMode}
      data-byos-banner="true"
      data-sticky-top={stickyTop ? 'true' : undefined}
      data-testid={stickyTop ? 'byos-persistent-banner' : undefined}
    >
      <div className="h wrap" style={{ gap: 8, minWidth: 0, flex: '1 1 auto' }}>
        <Badge
          tone={executionMode === 'byos_internal_self_use' ? 'warn' : 'good'}
        >
          {MODE_LABELS[executionMode]}
        </Badge>
        {executionMode === 'byos_internal_self_use' ? (
          <span
            className="self-use-banner-notice"
            data-testid="byos-notice-text"
          >
            {INTERNAL_SELF_USE_NOTICE}
          </span>
        ) : (
          <span className="self-use-banner-notice">
            正式受控通道已启用：原始供应商采集（G02）与逐次撤权闸口（C01）保持完整激活；切换通道须重新授权并新建运行。
          </span>
        )}
      </div>

      {onSelectMode && (
        <label className="h" style={{ gap: 6, fontSize: 12, flex: 'none' }}>
          <span>运行路径</span>
          <select
            aria-label="运行路径选择"
            value={executionMode}
            onChange={(e) => onSelectMode(e.target.value as ExecutionMode)}
            style={{
              background: 'var(--bg)',
              color: 'var(--fg)',
              border: '1px solid var(--stroke)',
              borderRadius: 7,
              padding: '4px 8px',
              fontSize: 12,
            }}
          >
            <option value="byos_internal_self_use">
              内部自用 · agy / Codex
            </option>
            <option value="byok">正式企业 · BYOK</option>
            <option value="n1x_vllm">正式私有化 · N1X vLLM</option>
          </select>
        </label>
      )}
    </div>
  );
}
