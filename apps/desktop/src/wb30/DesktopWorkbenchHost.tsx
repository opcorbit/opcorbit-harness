import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { HttpCockpitAdapter } from '@opcorbit/plane1-cockpit-runtime/adapter';
import type { Plane1HostBootstrapConfig } from '@opcorbit/plane1-cockpit-runtime/client-types';
import { Plane1ThinHostApp } from '@opcorbit/plane1-cockpit-runtime/host';
import { ShieldCheck, X } from 'lucide-react';
import { UnifiedWorkbench, type UnifiedWorkbenchProps } from '../../../../app/cockpit/UnifiedWorkbench';
import { DESKTOP_MACOS_CAPABILITIES, type WorkbenchRuntimeHealth } from '../../../../app/cockpit/wb30/host-contract';
import '../../../../app/cockpit/workbench.css';
import { INTERNAL_SELF_USE_NOTICE, type ExecutionMode } from '../data/syntheticFixtures';
import type { ResolvedTheme } from '../lib/themeMode';

type HostProps = {
  adapter: HttpCockpitAdapter;
  supportsWorkspace: () => boolean;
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
  useLayoutEffect(() => {
    onMounted(true);
    return () => onMounted(false);
  }, [onMounted]);
  useEffect(() => {
    if (!expanded) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !switchingChannel && !document.querySelector('[data-testid="desktop-updater-modal"]')) {
        onToggle(false);
        requestAnimationFrame(() => capsule.current?.focus());
      }
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [expanded, switchingChannel, onToggle]);

  return <>
    <UnifiedWorkbench {...props} chromeVariant="desktop" desktopChrome={desktopChrome}
      disableUrlSync={true} platformCapabilities={DESKTOP_MACOS_CAPABILITIES}
      theme={theme} onThemeChange={onThemeChange} readOnly={props.readOnly || Boolean(composerBlockedReason)}
      statusSlot={(className) => (
        <button ref={capsule} type="button" className={className} data-testid="byos-status-capsule"
          title={channel === '自用' ? INTERNAL_SELF_USE_NOTICE : channel}
          aria-label={channel + ' · 桌面安全与治理'} aria-haspopup="dialog" aria-expanded={expanded} onClick={() => onToggle(true)}>
          <ShieldCheck size={12} aria-hidden="true" />{channel}
        </button>
      )} />
    {expanded && createPortal(
      <div style={{ position: 'fixed', inset: 0, zIndex: 56, display: 'flex', alignItems: 'end', padding: '12px 72px' }}
        onClick={(event) => { if (event.target === event.currentTarget && !switchingChannel) onToggle(false); }}>
        <section className="tile stack" role="dialog" aria-modal="true" aria-label="桌面安全与治理" data-testid="byos-status-popover"
          style={{ width: 500, maxHeight: 'calc(100vh - 64px)', overflow: 'auto', background: 'var(--bg)',
            boxShadow: '0 8px 36px #0003', padding: 16, gap: 14 }}>
          <div className="between">
            <strong>桌面安全与治理</strong>
            <button autoFocus className="btn ghost" aria-label="关闭桌面安全与治理" disabled={switchingChannel}
              onClick={() => onToggle(false)}><X size={14} /></button>
          </div>
          {governance}
        </section>
      </div>, document.body)}
  </>;
}

export function DesktopWorkbenchHost(props: HostProps) {
  const { adapter, config, executionMode, composerBlockedReason, onHydrationError, onAccessLost, onExecutionModeObserved } = props;
  const [state, setState] = useState(() => adapter.getState());
  const [ip01, setIp01] = useState(false);
  const [ready, setReady] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const { supportsWorkspace } = props;
  const [health, setHealth] = useState<WorkbenchRuntimeHealth>('reconnecting');
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    if (ip01) return;
    const unsubscribe = adapter.subscribe((next) => {
      setState(next);
      onExecutionModeObserved(next.executionMode);
    });
    return unsubscribe;
  }, [adapter, ip01, onExecutionModeObserved]);
  useEffect(() => adapter.subscribeDraftRevocation(onAccessLost), [adapter, onAccessLost]);
  useEffect(() => { adapter.syncExecutionMode(executionMode); }, [adapter, executionMode]);
  useEffect(() => { adapter.setSendingBlocked(composerBlockedReason); }, [adapter, composerBlockedReason]);

  const connect = useCallback(async (reconnect: boolean) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setHealth('reconnecting');
    setUnsupported(false);
    try {
      const access = await adapter.checkAccess({ ip01Expected: false, reconnect, signal, legacyDesktopBridge: true,
        onIp01Detected: () => { controller.abort(); setIp01(true); },
      });
      if (signal.aborted) return false;
      if (access.kind !== 'ordinary') throw new Error('本地访问权限待核验。');
      await adapter.hydrateAll({ healthChecked: true });
      if (signal.aborted || adapter.getState().lastRevocationReason) return false;
      if (!supportsWorkspace()) {
        setReady(false);
        setUnsupported(true);
        setHealth('disconnected');
        return false;
      }
      onHydrationError(null);
      setReady(true);
      setHealth('connected');
      return true;
    } catch {
      if (!signal.aborted) setHealth('disconnected');
      return false;
    }
  }, [adapter, onHydrationError, supportsWorkspace]);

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
    {ip01 ? <Plane1ThinHostApp config={{ ...config, ip01Preview: true, webWorkspace: profile }}
      adapter={adapter} sessionToken="" ownerWorkspace={Workspace} showTopBanner={false}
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
