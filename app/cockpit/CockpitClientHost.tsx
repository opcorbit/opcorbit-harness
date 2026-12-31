/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure HTTP/SSE Browser Client Host for Web `/cockpit`.
 * Strictly zero static imports of local CLI/browser/worktree/quota driver packages.
 * Never embeds session tokens or human confirmation tokens in HTML/RSC payload.
 */

'use client';

import { useCallback } from 'react';
import { Plane1ThinHostApp } from '@opcorbit/plane1-cockpit-runtime/host';
import { UnifiedWorkbench, type UnifiedWorkbenchProps } from './UnifiedWorkbench';
import { Workflow } from './stories/Workflow';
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

function WebUnifiedWorkbenchHost(props: Pick<UnifiedWorkbenchProps, 'adapter' | 'state' | 'profile' | 'readOnly'>) {
  return <UnifiedWorkbench {...props} chromeVariant="web" storyOverlaySlot={(slotProps) => <Workflow {...slotProps} />} />;
}

export function CockpitClientHost({ config }: CockpitClientHostProps) {
  // null permits the local proxy's default session. An injected bridge owns
  // the identity even when its credential is temporarily empty.
  const readSessionToken = useCallback((): string | null => {
    const bridge = typeof window === 'undefined' ? undefined : window.__OPCORBIT_PLANE1_HOST_BRIDGE__;
    if (bridge == null) return null;
    try {
      return bridge.getSessionToken?.() ?? '';
    } catch {
      return '';
    }
  }, []);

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
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <Plane1ThinHostApp
          config={config}
          ownerWorkspace={config.webWorkspace ? WebUnifiedWorkbenchHost : undefined}
          sessionToken=""
          readSessionToken={readSessionToken}
          requestHumanConfirmToken={requestHumanConfirmToken}
          initialTheme="light"
        />
      </div>
    </div>
  );
}
