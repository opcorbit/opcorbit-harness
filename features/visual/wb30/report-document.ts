// SPDX-License-Identifier: Apache-2.0
import { DARK_CSS_VARIABLES, LIGHT_CSS_VARIABLES, type ThemeMode } from '@contracts/design-tokens';
import type { ReportFragment } from './report-fragment';

const bridge = `addEventListener("message", event => {
  const root = document.documentElement;
  if (event.source !== parent || event.origin !== root.dataset.hostOrigin) return;
  if (event.data === "orca-visual:theme:v1:dark") root.dataset.theme = "dark";
  if (event.data === "orca-visual:theme:v1:light") root.dataset.theme = "light";
});`;
const policy = "default-src 'none'; script-src 'sha256-hmWX6q2xxYaI9J4LAjiBAFKyAyiF6kdCz90If4you7w='; "
  + "style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; connect-src 'none'; frame-src 'none'; "
  + "object-src 'none'; media-src 'none'; form-action 'none'; base-uri 'none'; worker-src 'none'; manifest-src 'none'";

function palette(mode: ThemeMode) {
  const vars = mode === 'dark' ? DARK_CSS_VARIABLES : LIGHT_CSS_VARIABLES;
  const css = Object.entries(vars).map(([key, value]) => `${key}:${value}`).join(';');
  return `html[data-theme="${mode}"]{color-scheme:${mode};${css}}`;
}

const styles = `${palette('light')}${palette('dark')}
body{margin:0;padding:clamp(16px,4vw,44px);background:var(--wb30-surface);color:var(--wb30-text);
  font:15px/1.6 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
h2{margin:0;font-size:26px;letter-spacing:-.02em}p{margin:6px 0;color:var(--wb30-muted)}
section{display:flex;flex-wrap:wrap;gap:16px;margin:26px 0}
section>p{flex:1 1 160px;margin:0;padding:16px 20px;border-radius:12px;background:var(--home-subtle);font-size:14px}
section>p>strong{display:block;color:var(--wb30-text);font-size:24px}section>p:first-child{background:var(--wb30-selected)}
table{width:100%;border-collapse:collapse}caption{text-align:left;font-size:18px;font-weight:650;padding-bottom:12px}
th,td{padding:12px;text-align:right;border-bottom:1px solid var(--wb30-line)}tr>:first-child{text-align:left}
thead{background:var(--home-subtle);color:var(--wb30-muted);font-size:14px}tbody tr:hover{background:var(--wb30-hover)}
details{margin-top:22px}summary{cursor:pointer;color:var(--wb30-focus);line-height:var(--layout-touch-min);font-weight:600}
summary:focus-visible{outline:2px solid var(--wb30-focus)}`;

function serialize(nodes: ReportFragment): string {
  return nodes.map(node => typeof node === 'string'
    ? node.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    : `<${node.tag}>${serialize(node.children)}</${node.tag}>`).join('');
}

export function reportDocument(body: ReportFragment, origin: string, theme: ThemeMode) {
  const pin = origin.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<!doctype html><html lang="zh-CN" data-host-origin="${pin}" data-theme="${theme}"><head>`
    + `<meta http-equiv="Content-Security-Policy" content="${policy}"><style>${styles}</style>`
    + `<script>${bridge}</script></head><body>${serialize(body)}</body></html>`;
}
