// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup as render } from 'react-dom/server';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as Brand from '@/ui/harness/OpcOrbitBrand';
import * as Core from '@/ui/harness/OpcOrbitBrandCore';

const read = (path: string) => readFileSync(path, 'utf8');
const base = 'src/ui/harness/OpcOrbitBrand';
const web = read('src/ui/theme/globals.css');
const desktop = read('apps/desktop/src/styles/globals.css');
const workbench = read('app/cockpit/workbench.css');
const nav = read('features/shell/wb30/WorkbenchNav.module.css');
const plane = read('packages/plane1-cockpit-ui/src/styles/plane1-cockpit.css');
const bitmap = ['brand', 'png'].join('.');
const blend = ['mix', 'blend', 'mode'].join('-');
const darkMedia = '(prefers-color-scheme: dark)';
const reduce = '(prefers-reduced-motion: reduce)';
const require = createRequire(import.meta.url);
const { parse } = createRequire(require.resolve('next/package.json'))('postcss');

interface CssRule {
  selector: string;
  parent: { name?: string; params?: string };
  nodes: { prop: string; value: string }[];
  toString(): string;
}

function rules(css: string) {
  const result: CssRule[] = [];
  parse(css).walkRules((rule: CssRule) => { result.push(rule); });
  return result;
}

function declarations(css: string, selector: string, media?: string) {
  const matched = rules(css).filter(r => r.selector === selector && r.parent.params === media);
  expect(matched, selector).toHaveLength(1);
  return Object.fromEntries(matched[0]!.nodes.map(d => [d.prop, d.value]));
}

it('N1 rejects a restored bitmap or reference and pins transparent assets', () => {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8' }).split('\0').filter(f => f && existsSync(f));
  const clean = (s: string) => !s.toLowerCase().includes(bitmap);
  expect(clean('url(./' + bitmap + ')')).toBe(false);
  expect(files.filter(f => !clean(f))).toEqual([]);
  for (const path of files.filter(f => /\.(?:[cm]?[jt]sx?|css|html|svg)$/.test(f))) {
    expect(clean(read(path)), path).toBe(true);
  }
  for (const dir of ['app/cockpit', 'features/shell/wb30']) {
    expect(existsSync(dir + '/' + bitmap)).toBe(false);
  }
  const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const black = 'e3ddb03e1955826b29c327e6398b4ad444b565398cec16f251ebd763392dc7b6';
  expect(sha('public/mark.svg')).toBe(black);
  expect(sha('apps/desktop/public/mark.svg')).toBe(black);
  expect(sha('public/mark-white.svg')).toBe('115f91c9d0e202ea0f247d27358a50d046b5182065ca4abb271987bd4e2c4055');
});

it('N2 removes only the legacy brand hacks and leaves the landscape and home affordance intact', () => {
  const forbidden = (css: string) => rules(css).some(r =>
    /\.(logo|brand|mark)\b/.test(r.selector) && r.nodes.some(d =>
      d.prop === blend || /invert\s*\(|url\([^)]*\.png/i.test(d.value)));
  expect(forbidden('.brand > span {' + blend + ': multiply}')).toBe(true);
  for (const css of [web, desktop, nav, workbench]) expect(forbidden(css)).toBe(false);
  expect(workbench).not.toMatch(/\.mark\b/);
  expect(desktop).not.toMatch(/\.logo\b/);
  expect(nav).not.toMatch(/\.brand\s*>\s*span/);
  expect(declarations(workbench, ".orbit[data-theme='dark'] .fr-view")[blend]).toBe('screen');
  const landscape = rules(workbench).filter(r => r.selector === '.orbit .hero .fr-view' && !r.parent.name);
  expect(landscape).toHaveLength(2);
  expect(landscape.flatMap(r => r.nodes.filter(d => d.prop === 'background').map(d => d.value)))
    .toEqual(['url(./land.svg) center/100% 100% no-repeat']);
  expect(declarations(nav, '.brand > svg').color).toBe('#09090B');
  expect(declarations(nav, ".shell[data-theme='dark'] .brand > svg").color).toBe('#FFFFFF');
  expect(declarations(nav, ".shell:not([data-theme='light']) .brand > svg", darkMedia).color).toBe('#FFFFFF');
  expect(read('features/shell/wb30/WorkbenchNav.tsx')).toMatch(
    /<IconButton label="OpcOrbit 首页"[^]*?<OpcOrbitMark size=\{24\} decorative \/>\s*<\/IconButton>/);
});

function logoCount(file: string, input: string) {
  const source = ts.createSourceFile(file, input, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let count = 0;
  function visit(node: ts.Node) {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText() === 'img') {
      const attrs: Record<string, string> = {};
      for (const attr of node.attributes.properties) {
        if (ts.isJsxAttribute(attr) && attr.initializer && ts.isStringLiteral(attr.initializer)) {
          attrs[attr.name.getText()] = attr.initializer.text;
        }
      }
      const logo = attrs.className?.split(/\s+/).includes('logo');
      if (logo || attrs.src === '/mark.svg') {
        expect(logo, file).toBe(true);
        expect(attrs, file).toMatchObject({ src: '/mark.svg', alt: 'OpcOrbit' });
        count++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return count;
}

it('N3 pins ten legacy image declarations and explicit theme precedence', () => {
  const hosts = {
    'app/(auth)/login/page.tsx': 1,
    'features/shell/WorkbenchShell.tsx': 2,
    'features/today/TodayWorkspace.tsx': 1,
    'features/assignment/AssignmentWorkspace.tsx': 1,
    'features/deliverables/DeliverablesWorkspace.tsx': 1,
    'features/opportunity/OpportunityIndexView.tsx': 2,
    'features/opportunity/OpportunityDetailView.tsx': 2,
  };
  for (const [file, count] of Object.entries(hosts)) expect(logoCount(file, read(file)), file).toBe(count);
  expect(() => logoCount('bad.tsx', '<img className="logo" alt="" />')).toThrow();
  expect(declarations(web, '.logo')).toEqual({ width: '27px', height: '27px' });
  expect(declarations(web, '.mobile-menu-trigger', '(max-width: 650px)')).toMatchObject({
    display: 'inline-flex', 'min-height': '44px', 'min-width': '44px',
  });
  const swaps = (css: string) => rules(css).filter(r => /\.logo\b/.test(r.selector))
    .flatMap(r => r.nodes.filter(d => d.prop === 'content').map(d => [r.parent.params, r.selector, d.value]));
  const white = "url('/mark-white.svg')";
  const expected = [
    [undefined, ":root[data-theme='dark'] img.logo", white],
    [darkMedia, ":root:not([data-theme='light']) img.logo", white],
  ];
  expect(swaps(web.replace(":not([data-theme='light']) img.logo", ' img.logo'))).not.toEqual(expected);
  expect(swaps(web)).toEqual(expected);
});

function checkInstances(html: string, count: number) {
  const svgs = html.match(/<svg\b[^]*?<\/svg>/g) ?? [];
  expect(svgs).toHaveLength(count);
  const seen = new Set<string>();
  for (const svg of svgs) {
    const ids = [...svg.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]!);
    const refs = [...svg.matchAll(/url\(#([^)]+)\)/g)].map(m => m[1]!);
    expect(svg.match(/<mask\b/g)).toHaveLength(1);
    expect(svg.match(/<clipPath\b/g)).toHaveLength(2);
    expect(ids).toHaveLength(3);
    expect(refs.sort()).toEqual(ids.sort());
    for (const id of ids) {
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  }
}

const loaders = (middle: string | null) => h('div', null,
  h(Brand.OpcOrbitLoader, { key: 'first', size: 16 }),
  middle && h(Core.OpcOrbitLoader, { key: middle, size: 18 }),
  h(Core.OpcOrbitLoader, { key: 'last', size: 48 }));

it('N5 keeps references local across mixed SSR, removal, reinsertion and inactive fallback', async () => {
  const html = render(loaders('middle'));
  expect(() => checkInstances(html.replace(/url\(#[^)]+\)/, 'url(#neighbor)'), 3)).toThrow();
  checkInstances(html, 3);
  const { JSDOM } = createRequire(resolve('packages/plane1-cockpit-ui/package.json'))('jsdom');
  const dom = new JSDOM('<main></main>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  try {
    const update = (key: string | null) => {
      flushSync(() => root.render(loaders(key)));
      checkInstances(host.innerHTML, key ? 3 : 2);
      const masks = host.querySelectorAll('mask');
      return [masks[0]!.id, masks[masks.length - 1]!.id];
    };
    const ends = update('original');
    expect(update(null)).toEqual(ends);
    expect(update('new')).toEqual(ends);
  } finally {
    root.unmount();
    // Let React finish its scheduled work before disposing the document.
    await new Promise<void>(resolve => setImmediate(resolve));
    vi.unstubAllGlobals();
    dom.window.close();
  }
  for (const entry of [Brand, Core]) {
    const idle = render(h(entry.OpcOrbitLoader, { active: false }));
    expect(idle).toContain('role="img"');
    expect(idle).not.toMatch(/clipPath|role="status"/);
    expect(idle.match(/class="[^"]+"/)?.[0]).toBe(render(h(entry.OpcOrbitMark)).match(/class="[^"]+"/)?.[0]);
  }
});

it('N6 mirrors all motion and reduced-motion declarations, including keyframe order', () => {
  const module = read(base + '.module.css');
  const normalize = (css: string) => rules(css).map(r =>
    [r.parent.name, r.parent.params, r.selector, r.nodes.map(d => [d.prop, d.value])]);
  const mirror = (css: string) => normalize(css).filter(([, params, selector]) =>
    /\.e4-/.test(String(selector)) && selector !== 'svg.e4-root' || String(params).startsWith('e4-orbit'));
  const expected = normalize(module.replace(/\.(root|ring|cometHead|cometTail)\b/g, '.e4-$1')
    .replace(/orbit(Cruise|Breath)/g, 'e4-orbit$1'));
  expect(mirror(plane.replace('79.3', '0'))).not.toEqual(expected);
  expect(mirror(plane)).toEqual(expected);
  expect(declarations(workbench, '.e4RunSlot')).toEqual({
    position: 'relative', display: 'inline-block', flex: '0 0 18px', width: '18px', height: '18px', 'line-height': '0',
  });
  expect(declarations(workbench, '.e4Orbit')).toEqual({ position: 'absolute', inset: '0', 'pointer-events': 'none' });
  for (const [selector, animation, values] of [
    ['.e4Exit', 'e4RunOut', ['1', '0']], ['.e4Settle', 'e4RunIn', ['0', '1']],
  ] as const) {
    expect(declarations(workbench, selector).animation).toBe(animation + ' 160ms ease-out both');
    const frames = rules(workbench).filter(r => r.parent.name === 'keyframes' && r.parent.params === animation);
    expect(frames.map(r => [r.selector, r.nodes[0]?.prop, r.nodes[0]?.value])).toEqual([
      ['from', 'opacity', values[0]], ['to', 'opacity', values[1]],
    ]);
    expect(declarations(workbench, selector, reduce).animation).toBe('none');
  }
  expect(declarations(workbench, '.e4Exit', reduce).display).toBe('none');
  expect(declarations(workbench, '.e4Settle', reduce).opacity).toBe('1');
});

it('N6 keeps the desktop waiting gate out of flow and excludes retry states', () => {
  const stage = '.desktop-cockpit-stage';
  const waiting = stage + ' > .desktop-plane1-empty-state[role="status"]:not(:has(> button))';
  expect(declarations(desktop, stage).position).toBe('relative');
  const gate = stage + ' > .e4Gate';
  const moved = desktop.replace(/(\.e4Gate\s*\{[^}]*position:\s*)absolute/, '$1static');
  expect(declarations(moved, gate).position).toBe('static');
  expect(declarations(desktop, gate)).toEqual({
    display: 'none', position: 'absolute', left: '50%', bottom: 'calc(50% + 48px)',
    transform: 'translateX(-50%)', width: '48px', height: '48px', 'line-height': '0',
    'pointer-events': 'none', 'z-index': '2',
  });
  expect(declarations(desktop, waiting)['line-height']).toBe('24px');
  expect(rules(desktop).filter(r => r.selector.includes('.e4Gate') &&
    r.nodes.some(d => d.prop === 'display' && d.value !== 'none')).map(r => r.selector))
    .toEqual([waiting + ' + .e4Gate']);
  expect(declarations(desktop, waiting + ' + .e4Gate').display).toBe('block');
});

function monochrome(text: string) {
  const source = text.replaceAll('http://www.w3.org/2000/svg', '');
  expect(source).not.toMatch(/<\s*(?:style|image|script|foreignObject)\b|\b(?:style|href|src)\s*=|data:|base64|https?:|@import|requestAnimationFrame|setInterval|setTimeout/i);
  expect(source).not.toMatch(/url\((?!#|['"]\/mark-white\.svg['"]\))|(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color|gradient)a?\(/i);
  for (const [, ink] of source.matchAll(/(?:\b(?:color|stroke|fill)|--e4-(?:ink|inverse))\s*(?:=\s*["']|:\s*)([^;"'\n}]+)/gi)) {
    expect(ink?.trim()).toMatch(/^(?:none|currentColor|transparent|#(?:fff(?:fff)?|000(?:000)?|09090b)|var\(--e4-(?:ink|inverse)(?:, #09090B)?\))$/i);
  }
}

it('N7 restricts both renderers, the white master and all added CSS to local monochrome paint', () => {
  for (const css of [web, desktop]) {
    expect(declarations(css, ':root[data-theme=\'dark\']')).toMatchObject({ '--e4-ink': '#FFFFFF', '--e4-inverse': '#09090B' });
    expect(declarations(css, ".btn.primary svg.e4Loader").color).toBe('var(--e4-inverse)');
  }
  expect(declarations(plane, 'svg.e4-root').color).toBe('var(--e4-ink, #09090B)');
  expect(rules(plane).some(r => r.selector === ".p1-root:not([data-p1-theme='light'])" &&
    r.parent.params === darkMedia && r.nodes.some(d => d.prop === '--e4-ink' && d.value === '#FFFFFF'))).toBe(true);
  const core = read(base + 'Core.tsx');
  expect(core).not.toMatch(/\.css|\b(?:style|color|fill)\s*\??:|\bid\s*=\s*["']/);
  const samples = [core, read('public/mark-white.svg')];
  for (const entry of [Core, Brand]) {
    samples.push(render(h(entry.OpcOrbitMark)), render(h(entry.OpcOrbitLoader)));
  }
  for (const css of [web, desktop, nav, workbench, plane]) {
    const brandRules = rules(css).filter(r => /\.e4|--e4-|img\.logo|\.brand > svg|\.desktop-plane1-empty-state\[role/.test(r.toString())
      || /^e4/.test(r.parent.params ?? ''));
    expect(brandRules.length).toBeGreaterThan(0);
    samples.push(brandRules.join('\n'));
  }
  for (const sample of samples) {
    for (const mutation of ['fill="red"', 'color: #4455bb;', '<sty' + 'le>', ' style="x"',
      'da' + 'ta:', 'base' + '64', 'url(//external)', 'request' + 'AnimationFrame()']) {
      expect(() => monochrome(sample + '\n' + mutation)).toThrow();
    }
    monochrome(sample);
  }
});

it('N7 bundles Core as the single in-memory host JS and rejects the CSS Module entry', () => {
  const { buildSync } = createRequire(resolve('packages/plane1-cockpit-runtime/package.json'))('esbuild');
  const bundle = (entry: string) => buildSync({
    entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'browser',
    target: ['es2022'], jsx: 'automatic', logLevel: 'silent',
    alias: Object.fromEntries(['react', 'react-dom', 'lucide-react'].map(name => [name, resolve('node_modules', name)])),
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  expect(() => bundle(base + '.tsx')).toThrow(/CSS.*output path/i);
  const { outputFiles } = bundle(base + 'Core.tsx');
  expect(outputFiles).toHaveLength(1);
  expect(outputFiles[0].text).toContain('e4-cometHead');
  expect(outputFiles[0].text).toContain('opcorbit-loader-');
});
