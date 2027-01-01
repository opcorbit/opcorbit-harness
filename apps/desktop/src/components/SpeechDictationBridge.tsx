import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Mic, Square, X } from 'lucide-react';
import {
  desktopSpeechAction,
  isTauriRuntime,
  listenDesktopSpeechEvents,
  type DesktopSpeechEvent,
} from '../lib/tauriBridge';

const workForm = '.wb30-workbench form[aria-label="消息输入"]';
const inputSelector = `${workForm} textarea[aria-label="消息"], textarea[data-testid="composer-textarea"]`;
const overlays = 'dialog[open], [role="dialog"][aria-modal="true"], .wb30-drawer, .wb30-legacy-panel, [data-desktop-blocking-overlay="true"]';
function composerTarget(doc: Document) {
  const area = doc.querySelector<HTMLTextAreaElement>(inputSelector);
  // The legacy queued composer can hold a manual transcript while temporarily disabled.
  return !area || area.readOnly || (area.disabled && area.closest(workForm)) || area.closest('[inert]') ||
    doc.querySelector(overlays) ? null : area;
}

export function injectTranscriptIntoComposer(doc: Document, text: string): boolean {
  const area = composerTarget(doc);
  const view = doc.defaultView;
  const words = text.trim();
  if (!view || !area || !words || area.disabled || !area.isConnected) return false;
  const set = Object.getOwnPropertyDescriptor(view.HTMLTextAreaElement.prototype, 'value')?.set;
  if (!set) return false;
  const next = area.value + (area.value && !/\s$/u.test(area.value) ? ' ' : '') + words;
  if (area.maxLength >= 0 && next.length > area.maxLength) return false;
  // Use the native setter so React notices the change in its controlled textarea.
  set.call(area, next);
  area.dispatchEvent(new view.Event('input', { bubbles: true }));
  return area.value === next;
}

type Phase = 'checking' | 'idle' | 'starting' | 'listening' | 'stopping' | 'unavailable';

// Start and Stop run on separate native workers. Cleanup may reach the host
// before Start reserves the microphone, or lose its receipt during teardown.
async function stopIfStillActive(id: number) {
  const status = await desktopSpeechAction({ action: 'check_status' });
  if ((status.state === 'listening' || status.state === 'requesting_permission') && status.session_id === id) {
    await desktopSpeechAction({ action: 'stop' });
  }
}

export function SpeechDictationBridge({
  isAuthenticated,
  sessionViewGenerationRef,
}: {
  isAuthenticated: boolean;
  sessionViewGenerationRef: RefObject<number>;
}) {
  return isAuthenticated ? <DictationPanel sessionViewGenerationRef={sessionViewGenerationRef} /> : null;
}

function DictationPanel({ sessionViewGenerationRef }: { sessionViewGenerationRef: RefObject<number> }) {
  const [phase, setPhase] = useState<Phase>('checking');
  const [obscured, setObscured] = useState(false);
  const [preview, setPreview] = useState('');
  const [hint, setHint] = useState('');
  const [draft, setDraft] = useState('');
  const nativePending = useRef(false);
  const controls = useRef<{ toggle: () => void; interrupt: () => void; append: (text: string) => void } | null>(null);
  const bar = useRef<HTMLElement>(null);

  // The composer mounts asynchronously and grows with queued turns and attachments.
  useLayoutEffect(() => {
    const panel = bar.current;
    const workspace = panel?.parentElement;
    if (!panel || !workspace) return;
    let composer: Element | null = null;
    const position = () => {
      const { bottom, right } = workspace.getBoundingClientRect();
      const edge = composer?.getBoundingClientRect();
      panel.style.right = `${edge ? Math.max(16, right - edge.right) : 16}px`;
      const clearance = edge?.height ? bottom - edge.top + 10 : 16;
      panel.style.bottom = `${Math.max(16, Math.min(clearance, workspace.clientHeight - panel.offsetHeight))}px`;
    };
    const resize = new ResizeObserver(position);
    const attach = () => {
      const next = workspace.querySelector(`${workForm}, [data-testid="queued-composer"]`);
      setObscured(!composerTarget(document));
      controls.current?.interrupt();
      if (composer === next) return;
      if (composer) resize.unobserve(composer);
      composer = next;
      if (composer) resize.observe(composer);
      position();
    };
    const mounts = new MutationObserver(attach);
    mounts.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['inert', 'open', 'aria-modal', 'readonly', 'disabled', 'data-desktop-blocking-overlay', 'class'] });
    resize.observe(workspace);
    resize.observe(panel);
    attach();
    return () => { mounts.disconnect(); resize.disconnect(); };
  }, []);

  useEffect(() => {
    const generation = sessionViewGenerationRef.current;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let active: number | null = null;
    let target: Element | null = null;
    let starting = false;
    let stopping = false;
    // The native recognition callback may beat the invoke receipt.
    let early: DesktopSpeechEvent | undefined;
    const current = () => !disposed && sessionViewGenerationRef.current === generation;

    function idle(message = '') {
      nativePending.current = false;
      active = null;
      stopping = false;
      setPhase('idle');
      setPreview('');
      setHint(message);
    }

    function append(text: string) {
      if (!current() || !text.trim()) return;
      setDraft(injectTranscriptIntoComposer(document, text) ? '' : text);
    }

    function receive(event: DesktopSpeechEvent) {
      if (!current()) return;
      if (starting) {
        if (!early || event.session_id > early.session_id ||
          (event.session_id === early.session_id && early.kind === 'partial')) early = event;
        return;
      }
      if (event.session_id !== active) return;
      if (event.kind === 'partial') {
        if (!stopping) setPreview(event.text);
        return;
      }
      idle(event.hint);
      if (event.kind === 'final' && target) {
        if (target === composerTarget(document)) append(event.text);
        else setDraft(event.text);
      }
    }

    function interrupt() {
      if (!target || target === composerTarget(document)) return;
      target = null;
      if (starting) void desktopSpeechAction({ action: 'stop' });
      else if (active !== null && !stopping) void toggle();
    }

    async function toggle() {
      if (!current() || starting || stopping) return;
      setHint('');
      if (active !== null) {
        const id = active;
        stopping = true;
        setPhase('stopping');
        const status = await desktopSpeechAction({ action: 'stop' }).catch(() => null);
        if (!current() || active !== id) return;
        if (status?.state === 'stopping' && status.session_id === id) {
          // The native owner still owes this session its final or discarded event.
          nativePending.current = false;
          return;
        }
        if (!status || status.state === 'degraded') void stopIfStillActive(id).catch(() => {});
        idle(status?.state === 'degraded' ? status.hint : '听写已中断，可继续打字。');
        return;
      }
      target = composerTarget(document);
      if (!target) return;
      starting = true;
      early = undefined;
      setPhase('starting');
      nativePending.current = true;
      const status = await desktopSpeechAction({ action: 'start', user_initiated: true });
      starting = false;
      if (!current() || !target || target !== composerTarget(document)) {
        if (status.state === 'listening' || status.state === 'requesting_permission') {
          await stopIfStillActive(status.session_id);
        }
        if (current()) idle();
        return;
      }
      if (status.state === 'listening' || status.state === 'requesting_permission') {
        active = status.session_id;
        setPhase('listening');
        if (early) receive(early);
      } else {
        idle(status.state === 'degraded' ? status.hint : '听写已取消，请在主窗口重试。');
      }
      early = undefined;
    }

    async function connect() {
      let status = await desktopSpeechAction({ action: 'check_status' });
      if (!current()) return;
      // A previous panel may have disappeared mid-invoke. Never adopt its text.
      if (status.state === 'listening' || status.state === 'requesting_permission') {
        nativePending.current = true;
        const id = status.session_id;
        status = await desktopSpeechAction({ action: 'stop' });
        if (!current()) return;
        if (status.state === 'degraded') await stopIfStillActive(id);
        if (!current()) return;
        nativePending.current = false;
      }
      const off = await listenDesktopSpeechEvents(receive);
      if (!current()) return off();
      unlisten = off;
      idle(status.state === 'degraded' ? status.hint : '');
      controls.current = { toggle, append, interrupt };
    }

    if (isTauriRuntime()) {
      void connect().catch(() => {
        if (!current()) return;
        setHint('本机听写暂不可用，可继续打字。');
        setPhase('unavailable');
      });
    } else {
      setPhase('unavailable');
      setHint('请在 Mac 桌面应用中使用听写。');
    }
    return () => {
      disposed = true;
      controls.current = null;
      if (nativePending.current) {
        nativePending.current = false;
        void desktopSpeechAction({ action: 'stop' }).catch(() => {});
      }
      unlisten?.();
    };
  }, [sessionViewGenerationRef]);

  const listening = phase === 'listening';
  const busy = phase === 'checking' || phase === 'starting' || phase === 'stopping';
  const label = listening ? '停止听写' : phase === 'starting' ? '正在准备' : phase === 'stopping' ? '正在停止' : '听写';
  return (
    <aside ref={bar} aria-label="本机听写" data-testid="speech-dictation"
      style={{ position: 'absolute', right: 16, bottom: 16, zIndex: 35, display: 'flex', visibility: obscured ? 'hidden' : 'visible',
        flexDirection: 'column', alignItems: 'flex-end', gap: 6, maxWidth: 'min(340px, 90%)' }}>
      {(draft || preview || hint || listening) && (
        <div role="status" style={{ background: 'var(--bg)', color: 'var(--sub)', padding: '9px 12px',
          border: '1px solid var(--stroke)', borderRadius: 12, fontSize: 12.5, maxWidth: '100%',
          boxShadow: '0 4px 16px #0001', display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ overflowWrap: 'anywhere', maxHeight: '18vh', overflowY: 'auto' }}>
            {draft || hint || preview || '正在聆听，停止后填入草稿。'}
          </span>
          {(draft || hint) && (
            <button type="button" className="btn ghost" style={{ padding: 3 }}
              aria-label={draft ? '丢弃听写草稿' : '关闭听写提示'} title={draft ? '丢弃听写草稿' : '关闭听写提示'}
              onClick={() => draft ? setDraft('') : setHint('')}>
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {draft ? (
        <button type="button" className="btn" onClick={() => controls.current?.append(draft)}>填入听写草稿</button>
      ) : (
        <button type="button" className={listening ? 'btn danger' : 'btn'} disabled={busy || phase === 'unavailable'}
          title="仅本机识别，最长 60 秒。窗口失焦即取消。"
          style={{ borderRadius: 20, boxShadow: '0 2px 8px #0001', color: listening ? 'var(--bad)' : 'var(--key)' }}
          onClick={(event) => { if (event.isTrusted) controls.current?.toggle(); }}>
          {listening ? <Square size={13} fill="currentColor" aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
          {label}
        </button>
      )}
    </aside>
  );
}
