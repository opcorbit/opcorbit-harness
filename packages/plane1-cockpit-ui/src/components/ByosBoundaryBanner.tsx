'use client';

import type { ReactNode } from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  BYOS_INTERNAL_SELF_USE_NOTICE,
  FORMAL_CHANNEL_NOTICE,
} from '../constants';
import type { ExecutionMode } from '../types';

export interface ByosBoundaryBannerProps {
  executionMode: ExecutionMode;
  onRequestModeChange?: (nextMode: ExecutionMode) => void;
  /** Optional host-injected right-side slot (e.g., reauth trigger or environment indicator). */
  extraSlot?: ReactNode;
}

const MODE_LABELS: Record<ExecutionMode, string> = {
  byos_internal_self_use: 'BYOS 内部自用',
  byok: '企业 BYOK（正式）',
  n1x_vllm: '私有化 N1X vLLM（正式）',
};

/**
 * Independent non-scrolling top boundary banner slot.
 * Renders the verbatim 54-character BYOS notice in `byos_internal_self_use` mode.
 */
export function ByosBoundaryBanner({
  executionMode,
  onRequestModeChange,
  extraSlot,
}: ByosBoundaryBannerProps) {
  const isSelfUse = executionMode === 'byos_internal_self_use';

  return (
    <header
      className="p1-top-banner-slot"
      role="banner"
      aria-label="运行通道边界横幅"
      data-testid="byos-boundary-banner"
      data-execution-mode={executionMode}
      data-retry-interception-supported={isSelfUse ? 'false' : undefined}
      data-external-customer-delivery-blocked={isSelfUse ? 'true' : undefined}
    >
      <div className="p1-banner-inner">
        <div className="p1-banner-text" style={{ flexWrap: 'wrap', maxWidth: '100%', alignItems: 'baseline' }}>
          {isSelfUse ? (
            <ShieldAlert size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
          ) : (
            <ShieldCheck size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
          )}
          <span className={isSelfUse ? 'p1-badge p1-badge-warn' : 'p1-badge p1-badge-ok'}>
            {MODE_LABELS[executionMode]}
          </span>
          <span
            data-testid="byos-boundary-notice-text"
            style={{ flex: '1 1 16em', minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'normal' }}
          >
            {isSelfUse ? BYOS_INTERNAL_SELF_USE_NOTICE : FORMAL_CHANNEL_NOTICE}
          </span>
        </div>

        <div className="p1-row" style={{ flexWrap: 'wrap', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
          {onRequestModeChange && (
            <label className="p1-row" style={{ fontSize: 11.5, flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
              <span>通道</span>
              <select
                aria-label="运行通道切换"
                className="p1-select"
                style={{ minWidth: 0, maxWidth: '100%' }}
                value={executionMode}
                onChange={(e) =>
                  onRequestModeChange(e.target.value as ExecutionMode)
                }
              >
                <option value="byos_internal_self_use">
                  内部自用 · agy / Codex
                </option>
                <option value="byok">正式企业 · BYOK</option>
                <option value="n1x_vllm">正式私有化 · N1X vLLM</option>
              </select>
            </label>
          )}
          {extraSlot}
        </div>
      </div>
    </header>
  );
}
