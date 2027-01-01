import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HttpCockpitAdapter, type Plane1HostAccess } from '@opcorbit/plane1-cockpit-runtime/adapter';
import type { Plane1HostBootstrapConfig } from '@opcorbit/plane1-cockpit-runtime/client-types';
import type { Plane1ThinHostApp } from '@opcorbit/plane1-cockpit-runtime/host';
import { ShieldCheck, X } from 'lucide-react';
import { UnifiedWorkbench, type UnifiedWorkbenchProps } from '../../../../app/cockpit/UnifiedWorkbench';
import { DESKTOP_MACOS_CAPABILITIES, type WorkbenchRuntimeHealth } from '../../../../app/cockpit/wb30/host-contract';
import '../../../../app/cockpit/workbench.css';
import { INTERNAL_SELF_USE_NOTICE, type ExecutionMode } from '../data/syntheticFixtures';
import type { ResolvedTheme } from '../lib/themeMode';

// ThinHost owns the handshake, role lock, SSE and audit. Only accept its verified Owner.
export class DesktopAdapter extends HttpCockpitAdapter {
  enabled = false;
  preview = false;
  onOwner?: (enabled: boolean) => void;
  override async checkAccess(options: Parameters<HttpCockpitAdapter['checkAccess']>[0]): Promise<Plane1HostAccess> {
    const access = await super.checkAccess(options);
    if (options.ip01Expected && !options.signal?.aborted && access.kind === 'owner') {
      this.onOwner?.(this.enabled);
      if (!this.enabled) return { kind: 'error', ip01: true, message: '当前运行时未启用统一工作台', clearDraft: true };
    }
    return access;
  }
}

type HostProps = {
  adapter: DesktopAdapter;
  PreviewHost: typeof Plane1ThinHostApp;
  config: Plane1HostBootstrapConfig;
  executionMode: ExecutionMode;
  composerBlockedReason: string | null;
  theme: ResolvedTheme;
  onThemeChange: (theme: ResolvedTheme) => void;
  onExecutionModeObserved: (mode: ExecutionMode) => void;
  onHydrationError: (message: string | null) => void;
  onAccessLost: () => void;
  onMounted: (mounted: boolean) => void;
  governance: ReactNode;
  expanded: boolean;
  switchingChannel: boolean;
  onToggle: (open: boolean) => void;
};

const Host = createContext<HostProps | null>(null);
const profile = { displayName: '本机用户' };
const desktopChrome = { overlayTitleBar: true, trafficLightInsetLeftPx: 96, trafficLightTopPx: 44 };

function Workspace(props: UnifiedWorkbenchProps) {
  const { theme, onThemeChange, composerBlockedReason, onMounted, governance, expanded, switchingChannel, onToggle } = useContext(Host)!;
  const capsule = useRef<HTMLButtonElement>(null);
  const mode = props.state.executionMode;
  const channel = mode === 'byok' ? 'BYOK' : mode === 'n1x_vllm' ? 'N1X' : '自用';
  const { quotas, quotaRefresh, measuredQuota, wb30LiveByosEnabled } = props.state;
  const readings = ([
    ['Gemini', 'agy_gemini', 'agy', 'gemini'], ['3p', 'agy_3p_serial', 'agy', '3p'],
    ['Grok', 'grok', 'grok', 'grok'], ['Codex', 'codex', 'codex', 'codex'],
  ] as const).map(([name, channelId, source, family]) => {
    const measured = measuredQuota?.includes(source + '/' + family);
    const value = measured && quotas.find(bucket => bucket.channel === channelId);
    const degraded = Object.hasOwn(quotaRefresh?.collectorErrors ?? {}, source);
    const absent = source === 'codex' ? (wb30LiveByosEnabled ? '停采' : '未采')
      : quotaRefresh?.refreshing ? '待采' : '未知';
    const label = value ? Math.round(value.usedPercent) + '%' + (degraded ? '旧' : '') : degraded ? '' : absent;
    return name + ' ' + label + (degraded ? '降级' : '');
  }).join(' · ') + (quotaRefresh?.stale ? ' · 陈旧' : '');
  useLayoutEffect(() => {
    onMounted(true);
    return () => onMounted(false);
  }, [onMounted]);
  const menu = useRef<HTMLElement>(null);
  const close = () => {
    if (switchingChannel) return;
    onToggle(false);
    requestAnimationFrame(() => capsule.current?.focus());
  };
  useLayoutEffect(() => {
    const root = menu.current;
    if (!root) return;
    const notice = root.querySelector('[data-testid="byos-verbatim-notice"]');
    if (notice && !notice.firstElementChild) {
      const text = document.createElement('span');
      text.dataset.testid = 'byos-boundary-notice-text';
      text.textContent = notice.textContent;
      notice.replaceChildren(text);
    }
    let top = root;
    const blocked = new Set<HTMLElement>();
    const release = () => {
      for (const el of blocked) el.inert = false;
      blocked.clear();
    };
    const controls = () => Array.from(top.querySelectorAll<HTMLElement>('button:enabled, select:enabled, input:enabled, a[href]'))
      .filter(el => el.getClientRects().length && !el.closest('[inert]'));
    // Updater renders beside its trigger. Isolate siblings along its entire path to the portal.
    const sync = () => {
      const modal = root.querySelector<HTMLElement>('[data-testid="desktop-updater-modal"]');
      if ((modal ?? root) === top) return;
      top = modal ?? root;
      release();
      for (let node = top; node !== root; node = node.parentElement!) {
        for (const sibling of node.parentElement!.children) {
          if (sibling === node || !(sibling instanceof HTMLElement) || sibling.inert) continue;
          blocked.add(sibling);
          sibling.inert = true;
        }
      }
      (modal ? controls()[0] : root.querySelector<HTMLElement>('[data-testid="desktop-updater-pill"]'))?.focus();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' && event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') {
        if (top === root) close();
        else top.querySelector<HTMLButtonElement>('[data-testid="desktop-updater-close-btn"]:enabled')?.click();
        return;
      }
      const list = controls(), index = list.indexOf(document.activeElement as HTMLElement);
      list[(index + (event.shiftKey ? -1 : 1) + list.length) % list.length]?.focus();
    };
    const observer = new MutationObserver(sync);
    sync();
    observer.observe(root, { childList: true, subtree: true });
    window.addEventListener('keydown', key, true);
    return () => { observer.disconnect(); release(); window.removeEventListener('keydown', key, true); };
  }, [expanded, switchingChannel, onToggle, mode]);

  return <>
    <UnifiedWorkbench {...props} chromeVariant="desktop" desktopChrome={desktopChrome}
      disableUrlSync={true} platformCapabilities={DESKTOP_MACOS_CAPABILITIES}
      theme={theme} onThemeChange={onThemeChange} composerBlockedReason={composerBlockedReason}
      statusSlot={(className) => (
        <button ref={capsule} type="button" className={className} data-testid="byos-status-capsule"
          title={channel === '自用' ? INTERNAL_SELF_USE_NOTICE : channel}
          aria-label={channel + ' · 桌面安全与治理'} aria-haspopup="dialog" aria-expanded={expanded} onClick={() => onToggle(true)}>
          <ShieldCheck size={12} aria-hidden="true" />{channel}
        </button>
      )} />
    {expanded && createPortal(
      <div style={{ position: 'fixed', inset: 0, zIndex: 56, display: 'flex', alignItems: 'end', padding: '12px 72px' }}
        onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
        <section ref={menu} className="tile stack" role="dialog" aria-modal="true" aria-label="桌面安全与治理" data-testid="byos-status-popover"
          style={{ width: 500, maxHeight: 'calc(100vh - 64px)', overflow: 'auto', background: 'var(--bg)',
            boxShadow: '0 8px 36px #0003', padding: 16, gap: 14 }}>
          <div className="between">
            <strong>桌面安全与治理</strong>
            {!props.state.ip01 && <span role="status" aria-label={'各模型配额使用率 ' + readings}
              style={{ fontSize: 11, lineHeight: 1.2, maxWidth: 295 }}>{readings}</span>}
            <button autoFocus className="btn ghost" aria-label="关闭桌面安全与治理" disabled={switchingChannel}
              onClick={close}><X size={14} /></button>
          </div>
          {governance}
        </section>
      </div>, document.body)}
  </>;
}

export function DesktopWorkbenchHost(props: HostProps) {
  const { adapter, PreviewHost, config, executionMode, composerBlockedReason, onHydrationError, onAccessLost, onExecutionModeObserved } = props;
  const [state, setState] = useState(() => adapter.getState());
  const [ip01, setIp01] = useState(false);
  const [ready, setReady] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [health, setHealth] = useState<WorkbenchRuntimeHealth>('reconnecting');
  const active = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    adapter.onOwner = setEnabled;
    const off = adapter.subscribeDraftRevocation(() => {
      if (!adapter.preview) setHealth('disconnected');
    });
    return () => { off(); adapter.onOwner = undefined; };
  }, [adapter]);
  useEffect(() => {
    if (!ip01) return adapter.subscribe(next => {
      if (adapter.preview) return;
      if (next.lastRevocationReason) return onAccessLost();
      setState(next);
      onExecutionModeObserved(next.executionMode);
    });
  }, [adapter, ip01, onAccessLost, onExecutionModeObserved]);
  useEffect(() => { adapter.syncExecutionMode(executionMode); }, [adapter, executionMode]);
  useEffect(() => { adapter.setSendingBlocked(composerBlockedReason); }, [adapter, composerBlockedReason]);

  const connect = useCallback(async (reconnect: boolean) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const epoch = adapter.getDraftRevocationEpoch();
    setHealth('reconnecting');
    setUnsupported(false);
    try {
      const access = await adapter.checkAccess({ ip01Expected: false, reconnect, signal, legacyDesktopBridge: true,
        onIp01Detected: () => { controller.abort(); adapter.preview = true; setEnabled(adapter.enabled); setIp01(true); },
      });
      if (signal.aborted) return false;
      if (access.kind !== 'ordinary') throw new Error('本地访问权限待核验。');
      await adapter.hydrateAll({ healthChecked: true, signal });
      if (signal.aborted || adapter.getDraftRevocationEpoch() !== epoch) return false;
      setReady(adapter.enabled);
      setUnsupported(!adapter.enabled);
      setHealth(adapter.enabled ? 'connected' : 'disconnected');
      onHydrationError(adapter.enabled ? null : '当前运行时未启用统一工作台');
      return adapter.enabled;
    } catch {
      if (!signal.aborted) {
        setHealth('disconnected');
        onHydrationError('本地运行时未连通，请重试连接。');
      }
      return false;
    }
  }, [adapter, onHydrationError]);

  useEffect(() => {
    if (ip01) return;
    const offline = () => { active.current?.abort(); setHealth('disconnected'); };
    const online = () => { void connect(true); };
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    void connect(false);
    return () => {
      active.current?.abort();
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, [connect, ip01]);

  // Keep the existing IP01 role lock, reviewer gate, SSE and view audit intact.
  return <Host.Provider value={props}>
    {ip01 ? <PreviewHost config={{ ...config, ip01Preview: true, webWorkspace: profile }}
      adapter={adapter} sessionToken="" ownerWorkspace={enabled ? Workspace : undefined} showTopBanner={false}
      executionMode={executionMode} onExecutionModeObserved={onExecutionModeObserved}
      composerBlockedReason={composerBlockedReason} onHydrationError={onHydrationError} />
      : ready ? <Workspace adapter={adapter} state={state} profile={profile} runtimeHealth={health}
          onRetryRuntime={async () => { if (!await connect(true)) throw new Error('本地运行时核验未通过'); }} />
      : <div className="desktop-plane1-empty-state" role="status">
          {health === 'disconnected' ? <button className="btn" onClick={() => void connect(true)}>
            {unsupported ? '当前运行时未启用统一工作台' : '本地运行时未连通'}，重试连接</button>
            : '正在核验本地运行时与访问权限…'}
        </div>}
  </Host.Provider>;
}
