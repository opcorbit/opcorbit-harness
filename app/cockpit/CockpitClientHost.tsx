/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure HTTP/SSE Browser Client Host for Web `/cockpit`.
 * Strictly zero static imports of local CLI/browser/worktree/quota driver packages.
 * Never embeds session tokens or human confirmation tokens in HTML/RSC payload.
 */

'use client';

import { useCallback, useState } from 'react';
import { Plane1ThinHostApp } from '@opcorbit/plane1-cockpit-runtime/host';
import type {
  Plane1HostBootstrapConfig,
  Plane1HostBridge,
  Plane1HumanConfirmBridge,
  Plane1HumanConfirmContext,
} from '@opcorbit/plane1-cockpit-runtime/client-types';

declare global {
  interface Window {
    __OPCORBIT_PLANE1_HOST_BRIDGE__?: Plane1HostBridge;
    __OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__?: Plane1HumanConfirmBridge;
  }
}

export interface CockpitClientHostProps {
  readonly config: Plane1HostBootstrapConfig;
}

export function CockpitClientHost({ config }: CockpitClientHostProps) {
  const [hydrationError, setHydrationError] = useState<string | null>(null);
  const [mountKey, setMountKey] = useState(0);

  // Read optional out-of-band bridge token if host injected one; otherwise the same-origin
  // loopback proxy `/api/plane1/*` attaches the server-side local runtime session token.
  const sessionToken =
    typeof window !== 'undefined'
      ? (window.__OPCORBIT_PLANE1_HOST_BRIDGE__?.getSessionToken?.() ?? '')
      : '';

  // Independent high-risk human confirmation flow (strictly separated from sessionToken).
  const requestHumanConfirmToken = useCallback(
    async (ctx: Plane1HumanConfirmContext): Promise<string | null> => {
      if (typeof window === 'undefined') return null;
      const bridge = window.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__;
      if (bridge?.requestHumanConfirmToken) {
        return await bridge.requestHumanConfirmToken(ctx);
      }
      const entered = window.prompt(
        `高危不可逆操作确认（${ctx.action}）：${ctx.summary ?? ctx.actionId}\n请输入由本机运行时签发的独立人工确认令牌（不会随普通会话令牌缓存在页面）：`,
      );
      return entered && entered.trim().length > 0 ? entered.trim() : null;
    },
    [],
  );

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
      }}
      data-testid="web-cockpit-host"
    >
      {hydrationError && (
        <div
          role="alert"
          data-testid="web-cockpit-runtime-offline-banner"
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '8px 14px',
            background: '#fef2f2',
            color: '#991b1b',
            borderBottom: '1px solid #fecaca',
            fontSize: 12.5,
          }}
        >
          <span>
            本地 Plane 1 运行时未连通（禁止展示伪造样例数据）：{hydrationError}
          </span>
          <button
            type="button"
            className="p1-btn"
            onClick={() => {
              setHydrationError(null);
              setMountKey((k) => k + 1);
            }}
          >
            重试连接
          </button>
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <Plane1ThinHostApp
          key={mountKey}
          config={config}
          sessionToken={sessionToken}
          requestHumanConfirmToken={requestHumanConfirmToken}
          initialTheme="light"
          onHydrationError={setHydrationError}
        />
      </div>
    </div>
  );
}
