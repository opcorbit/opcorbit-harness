'use client';

import { createElement, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DARK_CSS_VARIABLES, LIGHT_CSS_VARIABLES, type ThemeMode } from '@contracts/design-tokens';
import { scanReport, type ReportFragment } from './report-fragment';
import { reportDocument } from './report-document';
import { RedactedShare, type ShareProps } from './RedactedShare';

const sandbox = 'allow-scripts' as const;
type ReportProps = { readonly reportHtml: string; readonly theme: ThemeMode; readonly hostMode?: 'web' | 'desktop' };

function nativeContent(nodes: ReportFragment): ReactNode {
  return nodes.map((node, key) => typeof node === 'string' ? node
    : createElement(node.tag, { key }, nativeContent(node.children)));
}

function hostOrigin(): string | null {
  try {
    const origin = window.location.origin;
    if (origin === 'null' || origin !== window.origin) return null;
    const url = new URL(origin);
    if (!url.hostname) return null;
    if (url.protocol === 'tauri:') return origin === `tauri://${url.host}` ? origin : null;
    return (url.protocol === 'https:' || url.protocol === 'http:') && origin === url.origin ? origin : null;
  } catch { return null; }
}

function ReportFrame({ body, origin, theme }: { body: ReportFragment; origin: string; theme: ThemeMode }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const themeRef = useRef(theme);
  const documentRef = useRef<string | null>(null);
  const [srcDoc, setSrcDoc] = useState<string>();
  function syncTheme() {
    frame.current?.contentWindow?.postMessage(`orca-visual:theme:v1:${themeRef.current}`, '*');
  }
  useEffect(() => {
    themeRef.current = theme;
    documentRef.current ??= reportDocument(body, origin, theme);
    setSrcDoc(documentRef.current);
    syncTheme();
  }, [body, origin, theme]);

  return srcDoc && <iframe ref={frame} title="交互式报表" sandbox={sandbox} referrerPolicy="no-referrer"
    srcDoc={srcDoc} onLoad={syncTheme} style={{ display: 'block', width: '100%', height: 'min(720px, 80vh)', border: 0 }} />;
}

export function SafeReportVisualFrame({ reportHtml, theme, hostMode = 'web', ...share }: ReportProps & ShareProps) {
  const desktop = hostMode === 'desktop';
  const body = useMemo(() => scanReport(reportHtml), [reportHtml]);
  const [mounted, setMounted] = useState(false);
  const pinned = useRef<string | null | undefined>(undefined);
  const [origin, setOrigin] = useState<string | null>();
  useEffect(() => {
    setMounted(true);
    if (hostMode !== 'web') return;
    if (pinned.current === undefined) pinned.current = hostOrigin();
    setOrigin(pinned.current);
  }, [hostMode]);
  const dark = theme === 'dark';
  const vars = Object.fromEntries(Object.entries(dark ? DARK_CSS_VARIABLES : LIGHT_CSS_VARIABLES));
  const blocked = !body || (!desktop && (hostMode !== 'web' || origin === null)) || (!dark && theme !== 'light');
  // Desktop CSP disallows serialized inline styles. React applies individual CSS properties after hydration.
  return (
    <section aria-label="安全报表预览" data-theme={dark ? 'dark' : 'light'} style={mounted ? {
      ...vars, colorScheme: dark ? 'dark' : 'light', overflow: 'hidden', background: 'var(--wb30-surface)',
      color: 'var(--wb30-text)', border: '1px solid var(--wb30-line)', borderRadius: 16 } : undefined}>
      {blocked ? (
        <div role="alert" style={mounted ? { margin: 24, padding: 24, borderRadius: 12, color: 'var(--bad)',
          background: 'var(--badBg)', border: '1px solid var(--badLine)' } : undefined}>
          <strong>已阻止报表预览</strong>
          <div>报表内容或当前环境未通过安全检查。请使用不含脚本和外部资源的报表，大小不超过 512 KiB。</div>
        </div>
      ) : body && (desktop || origin) ? (
        <>
          {desktop ? (
            <article key={reportHtml} style={mounted ? { padding: 24, overflow: 'auto', fontVariantNumeric: 'tabular-nums' } : undefined}>
              {nativeContent(body)}
            </article>
          ) : origin && <ReportFrame key={reportHtml} body={body} origin={origin} theme={theme} />}
          {mounted && <RedactedShare key={hostMode} {...share} reportHtml={reportHtml} />}
        </>
      ) : <div role="status">正在检查报表…</div>}
    </section>
  );
}
