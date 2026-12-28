'use client';

import { Activity } from 'lucide-react';
import { evaluateQuotaTrafficLight } from '../adapters/stateGuards';
import type {
  QuotaBucketItem,
  QuotaChannelId,
  SingleActiveOwnership,
} from '../types';

export interface QuotaTrafficLightBarProps {
  quotas: readonly QuotaBucketItem[];
  singleActiveOwnership?: SingleActiveOwnership | null;
}

const CHANNEL_ORDER: readonly QuotaChannelId[] = [
  'agy_gemini',
  'agy_3p_serial',
  'codex',
  'grok',
];

const DEFAULT_CHANNEL_LABELS: Record<QuotaChannelId, string> = {
  agy_gemini: 'agy Gemini',
  agy_3p_serial: '3p 串行槽',
  codex: 'codex',
  grok: 'grok',
};

const LEVEL_LABELS = {
  green: '正常',
  amber: '预警',
  red: '告警',
} as const;

export function QuotaTrafficLightBar({
  quotas,
  singleActiveOwnership,
}: QuotaTrafficLightBarProps) {
  const byChannel = new Map<QuotaChannelId, QuotaBucketItem>();
  for (const item of quotas) {
    byChannel.set(item.channel, item);
  }

  return (
    <section
      className="p1-quota-bar"
      aria-label="实时配额红绿灯与单活归属"
      data-testid="quota-traffic-light-bar"
    >
      <div className="p1-between">
        <span className="p1-row" style={{ fontWeight: 600 }}>
          <Activity size={12} aria-hidden="true" />
          <span>配额红绿灯</span>
        </span>
        <span
          className={
            singleActiveOwnership?.active ? 'p1-badge p1-badge-warn' : 'p1-badge'
          }
          data-testid="single-active-ownership-tag"
          title={
            singleActiveOwnership?.runId
              ? `运行 ID: ${singleActiveOwnership.runId}`
              : undefined
          }
        >
          {singleActiveOwnership?.active && singleActiveOwnership.ownerBotName
            ? `单活归属: ${singleActiveOwnership.ownerBotName}`
            : '单活槽空闲'}
        </span>
      </div>

      <div className="p1-quota-grid">
        {CHANNEL_ORDER.map((channel) => {
          const item = byChannel.get(channel);
          if (!item) {
            return (
              <div
                key={channel}
                className="p1-quota-pill"
                data-channel={channel}
                data-level="unknown"
              >
                <span className="p1-truncate">{DEFAULT_CHANNEL_LABELS[channel]}</span>
                <span className="p1-muted">--</span>
              </div>
            );
          }

          const level = evaluateQuotaTrafficLight(item);
          const pct = Math.max(0, Math.min(100, Math.round(item.usedPercent)));
          const titleParts = [
            `${item.label || DEFAULT_CHANNEL_LABELS[channel]}: ${pct}% (${LEVEL_LABELS[level]})`,
          ];
          if (item.channel === 'agy_3p_serial') {
            titleParts.push(
              item.serialSlotBusy
                ? `串行槽占用中${item.serialSlotHolder ? ` (${item.serialSlotHolder})` : ''}`
                : '串行槽空闲',
            );
          }
          if (item.detail) titleParts.push(item.detail);
          if (item.resetHint) titleParts.push(item.resetHint);

          return (
            <div
              key={channel}
              className="p1-quota-pill"
              data-channel={channel}
              data-level={level}
              data-testid={`quota-item-${channel}`}
              title={titleParts.join(' · ')}
            >
              <span className="p1-row" style={{ gap: 4, minWidth: 0 }}>
                <span
                  className="p1-dot"
                  data-level={level}
                  aria-label={`${item.label || DEFAULT_CHANNEL_LABELS[channel]} 状态 ${LEVEL_LABELS[level]}`}
                />
                <span className="p1-truncate">
                  {item.label || DEFAULT_CHANNEL_LABELS[channel]}
                </span>
              </span>
              <span className="p1-mono" style={{ fontWeight: 600 }}>
                {pct}%
                {item.channel === 'agy_3p_serial' && item.serialSlotBusy
                  ? '·忙'
                  : ''}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
