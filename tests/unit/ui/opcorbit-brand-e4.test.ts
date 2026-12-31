import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OpcOrbitLoader, OpcOrbitMark } from '@/ui/harness';

const REPO_ROOT = path.resolve(__dirname, '../../..');

const LOCKED_MARK_BLACK_SHA256 =
  'e3ddb03e1955826b29c327e6398b4ad444b565398cec16f251ebd763392dc7b6';
const LOCKED_APPICON_BLACK_SHA256 =
  '254595d70c873f85ee8820c0f7a613748bda82cdc922181e06538023c6d3ae10';
const LOCKED_APPICON_WHITE_SHA256 =
  '912e49a1d60a1fd24935fc84eb51a50657e23e51eaf414b2077fb30ef4e39b71';

const MONOCHROME_HEX_ALLOWLIST = new Set([
  '#000',
  '#000000',
  '#fff',
  '#ffffff',
  '#09090b',
  '#141417',
  '#050507',
  '#f3f3f5',
]);

const FORBIDDEN_LEGACY_HEXES = ['#1c254a', '#a6b6ff', '#71b9b7', '#455bc4'];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICNS_SIGNATURE = Buffer.from('icns', 'ascii');
const ICO_SIGNATURE = Buffer.from([0x00, 0x00, 0x01, 0x00]);

function sha256File(relPath: string): string {
  const bytes = fs.readFileSync(path.join(REPO_ROOT, relPath));
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readUtf8(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface DecodedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  rgba: Uint8Array;
}

function decodeRgbaPng(bytes: Buffer): DecodedPng {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new Error(`Truncated PNG chunk "${type}"`);
    }
    const chunkData = bytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8] ?? 0;
      colorType = chunkData[9] ?? 0;
      interlace = chunkData[12] ?? 0;
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
    throw new Error(
      `Expected 8-bit non-interlaced RGBA PNG, got bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`,
    );
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  const expectedLen = (stride + 1) * height;
  if (inflated.length !== expectedLen) {
    throw new Error(`Unexpected inflated length ${inflated.length} !== ${expectedLen}`);
  }

  const rgba = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filterType = inflated[rowStart] ?? 0;
    const outRowStart = y * stride;
    const prevRowStart = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[rowStart + 1 + x] ?? 0;
      const a = x >= bpp ? (rgba[outRowStart + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (rgba[prevRowStart + x] ?? 0) : 0;
      const c = y > 0 && x >= bpp ? (rgba[prevRowStart + x - bpp] ?? 0) : 0;

      let recon: number;
      if (filterType === 0) {
        recon = raw;
      } else if (filterType === 1) {
        recon = (raw + a) & 0xff;
      } else if (filterType === 2) {
        recon = (raw + b) & 0xff;
      } else if (filterType === 3) {
        recon = (raw + ((a + b) >> 1)) & 0xff;
      } else if (filterType === 4) {
        recon = (raw + paethPredictor(a, b, c)) & 0xff;
      } else {
        throw new Error(`Unsupported PNG scanline filter type: ${filterType}`);
      }
      rgba[outRowStart + x] = recon;
    }
  }

  return { width, height, bitDepth, colorType, interlace, rgba };
}

function extractMediaBlock(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css);
  if (!match) return '';
  const openBrace = css.indexOf('{', match.index);
  if (openBrace === -1) return '';
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBrace + 1, i);
    }
  }
  return '';
}

function parseCssRules(cssBlock: string): Array<{ selectors: string[]; body: string }> {
  const rules: Array<{ selectors: string[]; body: string }> = [];
  const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of cssBlock.matchAll(rulePattern)) {
    const selectors = (match[1] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const body = match[2] ?? '';
    rules.push({ selectors, body });
  }
  return rules;
}

function extractIcnsChunk(bytes: Buffer, targetType: string): Buffer | null {
  if (bytes.length < 8 || !bytes.subarray(0, 4).equals(ICNS_SIGNATURE)) return null;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const type = bytes.subarray(offset, offset + 4).toString('ascii');
    const size = bytes.readUInt32BE(offset + 4);
    if (size < 8 || offset + size > bytes.length) break;
    if (type === targetType) {
      return bytes.subarray(offset + 8, offset + size);
    }
    offset += size;
  }
  return null;
}

describe('OpcOrbit E4 B&W brand assets and shared harness components (PR-1)', () => {
  it('NEG-01: isolates useId() mask/clipPath IDs across >=3 concurrent instances with zero static IDs', () => {
    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(OpcOrbitMark, { size: 16 }),
        createElement(OpcOrbitMark, { size: 24, label: 'Brand B' }),
        createElement(OpcOrbitMark, { size: 48, decorative: true }),
        createElement(OpcOrbitLoader, { size: 16 }),
        createElement(OpcOrbitLoader, { size: 24, label: 'Thinking' }),
        createElement(OpcOrbitLoader, { size: 48, decorative: true }),
      ),
    );

    const maskIds = [...html.matchAll(/<mask\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1] ?? '');
    const clipIds = [...html.matchAll(/<clipPath\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1] ?? '');
    const allIds = [...maskIds, ...clipIds];

    expect(maskIds.length).toBeGreaterThanOrEqual(6);
    expect(clipIds.length).toBeGreaterThanOrEqual(6);
    expect(new Set(allIds).size).toBe(allIds.length);

    for (const id of allIds) {
      expect(id).toMatch(/^opcorbit-(?:mark|loader)-[a-zA-Z0-9_-]+$/);
    }

    const definedIds = new Set(allIds);
    const maskRefs = [...html.matchAll(/\bmask="url\(#([^)]+)\)"/g)].map((m) => m[1] ?? '');
    const clipRefs = [...html.matchAll(/\bclip-path="url\(#([^)]+)\)"/g)].map((m) => m[1] ?? '');
    expect(maskRefs.length).toBeGreaterThanOrEqual(6);
    expect(clipRefs.length).toBeGreaterThanOrEqual(6);
    for (const ref of [...maskRefs, ...clipRefs]) {
      expect(definedIds.has(ref)).toBe(true);
    }

    // Negative control: component markup must never reuse hardcoded static SVG IDs
    expect(html).not.toMatch(/\bid="(?:m1|b1|f1|mcc|mbk|mwh|mk)"/);

    // Verify accessibility roles for semantic vs decorative modes
    const markSemantic = renderToStaticMarkup(createElement(OpcOrbitMark));
    expect(markSemantic).toContain('role="img"');
    expect(markSemantic).toContain('aria-label="OpcOrbit"');
    expect(markSemantic).not.toContain('aria-hidden');

    const markDecorative = renderToStaticMarkup(createElement(OpcOrbitMark, { decorative: true }));
    expect(markDecorative).toContain('aria-hidden="true"');
    expect(markDecorative).not.toContain('role="img"');
    expect(markDecorative).not.toContain('aria-label=');

    const loaderSemantic = renderToStaticMarkup(createElement(OpcOrbitLoader));
    expect(loaderSemantic).toContain('role="status"');
    expect(loaderSemantic).toContain('aria-label="OpcOrbit Loading"');
    expect(loaderSemantic).not.toContain('aria-hidden');

    const loaderDecorative = renderToStaticMarkup(
      createElement(OpcOrbitLoader, { decorative: true }),
    );
    expect(loaderDecorative).toContain('aria-hidden="true"');
    expect(loaderDecorative).not.toContain('role="status"');
    expect(loaderDecorative).not.toContain('aria-label=');
  });

  it('NEG-02: enforces prefers-reduced-motion static frame, CSS module key parity, and active=false regression', () => {
    const css = readUtf8('src/ui/harness/OpcOrbitBrand.module.css');
    const tsx = readUtf8('src/ui/harness/OpcOrbitBrand.tsx');
    const dts = readUtf8('src/ui/harness/OpcOrbitBrand.module.css.d.ts');

    expect(css).toContain('1.8s');
    expect(css).toMatch(/cubic-bezier\(\s*0?\.42\s*,\s*0?\.08\s*,\s*0?\.58\s*,\s*0?\.92\s*\)/);
    expect(css).not.toMatch(/@keyframes[\s\S]*?rotate\s*\(/i);

    const reducedBlock = extractMediaBlock(
      css,
      /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/,
    );
    expect(reducedBlock.length).toBeGreaterThan(0);
    const reducedRules = parseCssRules(reducedBlock);
    const hasReducedDecl = (selector: string, declPattern: RegExp): boolean =>
      reducedRules.some(
        (rule) => rule.selectors.includes(selector) && declPattern.test(rule.body),
      );
    expect(hasReducedDecl('.ring', /\banimation\s*:\s*none\b/)).toBe(true);
    expect(hasReducedDecl('.cometHead', /\banimation\s*:\s*none\b/)).toBe(true);
    expect(hasReducedDecl('.cometTail', /\banimation\s*:\s*none\b/)).toBe(true);
    expect(hasReducedDecl('.cometHead', /\bstroke-dashoffset\s*:\s*79\.3\b/)).toBe(true);
    expect(hasReducedDecl('.cometTail', /\bstroke-dashoffset\s*:\s*79\.3\b/)).toBe(true);

    // Vitest CSS module Proxy bidirectional parity check
    const referencedKeys = new Set(
      [...tsx.matchAll(/\bstyles\.([a-zA-Z0-9_]+)/g)].map((m) => m[1] ?? ''),
    );
    expect(referencedKeys.size).toBeGreaterThanOrEqual(4);
    for (const key of referencedKeys) {
      expect(css).toMatch(new RegExp(`\\.${key}\\b`));
      expect(dts).toMatch(new RegExp(`\\b${key}\\s*:\\s*string\\b`));
    }

    // active={false} cleanly falls back to static OpcOrbitMark without comet clipPaths or status role
    const idleHtml = renderToStaticMarkup(createElement(OpcOrbitLoader, { active: false }));
    expect(idleHtml).not.toContain('<clipPath');
    expect(idleHtml).not.toContain('role="status"');
    expect(idleHtml).toContain('role="img"');
    expect(idleHtml).toContain('aria-label="OpcOrbit"');
    expect(idleHtml).not.toContain('OpcOrbit Loading');
    expect(idleHtml).toMatch(/id="opcorbit-mark-[a-zA-Z0-9_-]+-mask"/);

    const activeHtml = renderToStaticMarkup(createElement(OpcOrbitLoader, { active: true }));
    expect(activeHtml).toContain('role="status"');
    expect(activeHtml).toContain('aria-label="OpcOrbit Loading"');

    const customActiveHtml = renderToStaticMarkup(
      createElement(OpcOrbitLoader, { active: true, label: 'Syncing' }),
    );
    expect(customActiveHtml).toContain('role="status"');
    expect(customActiveHtml).toContain('aria-label="Syncing"');

    const customIdleHtml = renderToStaticMarkup(
      createElement(OpcOrbitLoader, { active: false, label: 'Syncing' }),
    );
    expect(customIdleHtml).toContain('role="img"');
    expect(customIdleHtml).toContain('aria-label="Syncing"');
  });

  it('NEG-03: enforces Tauri strict CSP compliance on components and pure vector mark.svg assets', () => {
    const rendered = [
      renderToStaticMarkup(createElement(OpcOrbitMark, { size: 16 })),
      renderToStaticMarkup(createElement(OpcOrbitLoader, { size: 24 })),
      renderToStaticMarkup(createElement(OpcOrbitLoader, { size: 48, active: false })),
    ].join('\n');

    expect(rendered).not.toMatch(/<style\b/i);
    expect(rendered).not.toMatch(/\sstyle=/i);

    const tsx = readUtf8('src/ui/harness/OpcOrbitBrand.tsx');
    expect(tsx).not.toMatch(/<style\b/i);
    expect(tsx).not.toMatch(/\bstyle\s*=/);
    expect(tsx).not.toMatch(/\b(?:color|fill|style)\s*\?:/);

    for (const relPath of ['public/mark.svg', 'apps/desktop/public/mark.svg']) {
      expect(sha256File(relPath)).toBe(LOCKED_MARK_BLACK_SHA256);
      const raw = readUtf8(relPath);
      expect(raw).not.toMatch(/data:/i);
      expect(raw).not.toMatch(/base64/i);
      expect(raw).not.toMatch(/<image\b/i);
      expect(raw).not.toMatch(/<style\b/i);
      expect(raw).not.toMatch(/prefers-color-scheme/i);
    }
  });

  it('NEG-04: enforces Grok pure B&W monochrome discipline with zero colored hex/rgb/hsl tokens', () => {
    const targetFiles = [
      'src/ui/harness/OpcOrbitBrand.tsx',
      'src/ui/harness/OpcOrbitBrand.module.css',
      'public/mark.svg',
      'apps/desktop/public/mark.svg',
      'apps/desktop/scripts/gen-icons.mjs',
      'apps/desktop/src-tauri/icons/masters/opcorbit-e4-appicon-black.svg',
      'apps/desktop/src-tauri/icons/masters/opcorbit-e4-appicon-white.svg',
    ];

    for (const relPath of targetFiles) {
      const content = readUtf8(relPath);
      const stripped = content.replace(/url\(#[^)]+\)/g, 'url()');
      const hexMatches = stripped.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
      for (const hex of hexMatches) {
        expect(
          MONOCHROME_HEX_ALLOWLIST.has(hex.toLowerCase()),
          `Forbidden non-monochrome hex "${hex}" in ${relPath}`,
        ).toBe(true);
      }
      expect(stripped, `Forbidden rgb()/rgba() in ${relPath}`).not.toMatch(/\brgba?\s*\(/i);
      expect(stripped, `Forbidden hsl()/hsla() in ${relPath}`).not.toMatch(/\bhsla?\s*\(/i);
      const lower = content.toLowerCase();
      for (const legacy of FORBIDDEN_LEGACY_HEXES) {
        expect(lower, `Forbidden legacy color "${legacy}" in ${relPath}`).not.toContain(legacy);
      }
    }
  });

  it('NEG-05a: verifies locked master SVGs, clean gen-icons.mjs source, and decoded RGBA squircle desktop icons', () => {
    expect(
      sha256File('apps/desktop/src-tauri/icons/masters/opcorbit-e4-appicon-black.svg'),
    ).toBe(LOCKED_APPICON_BLACK_SHA256);
    expect(
      sha256File('apps/desktop/src-tauri/icons/masters/opcorbit-e4-appicon-white.svg'),
    ).toBe(LOCKED_APPICON_WHITE_SHA256);

    const genIconsSrc = readUtf8('apps/desktop/scripts/gen-icons.mjs');
    expect(genIconsSrc).not.toMatch(/\/Users\/|\/home\/|[A-Za-z]:\\Users\\/);
    expect(genIconsSrc).toContain('masters');
    expect(genIconsSrc).toContain(LOCKED_APPICON_BLACK_SHA256);
    expect(genIconsSrc).toContain(LOCKED_APPICON_WHITE_SHA256);
    expect(genIconsSrc).toContain('mkdtempSync');
    expect(genIconsSrc).toContain('tauri.js');

    const iconChecks: Array<{ file: string; magic: Buffer }> = [
      { file: 'apps/desktop/src-tauri/icons/32x32.png', magic: PNG_SIGNATURE },
      { file: 'apps/desktop/src-tauri/icons/128x128.png', magic: PNG_SIGNATURE },
      { file: 'apps/desktop/src-tauri/icons/128x128@2x.png', magic: PNG_SIGNATURE },
      { file: 'apps/desktop/src-tauri/icons/icon.icns', magic: ICNS_SIGNATURE },
      { file: 'apps/desktop/src-tauri/icons/icon.ico', magic: ICO_SIGNATURE },
    ];

    for (const { file, magic } of iconChecks) {
      const fullPath = path.join(REPO_ROOT, file);
      expect(fs.existsSync(fullPath), `Missing icon ${file}`).toBe(true);
      const bytes = fs.readFileSync(fullPath);
      expect(bytes.length, `Icon ${file} too small`).toBeGreaterThan(200);
      expect(bytes.subarray(0, magic.length).equals(magic), `Bad magic for ${file}`).toBe(true);
    }

    const pngExpectations: Array<{ file: string; size: number }> = [
      { file: 'apps/desktop/src-tauri/icons/32x32.png', size: 32 },
      { file: 'apps/desktop/src-tauri/icons/128x128.png', size: 128 },
      { file: 'apps/desktop/src-tauri/icons/128x128@2x.png', size: 256 },
    ];

    for (const { file, size } of pngExpectations) {
      const decoded = decodeRgbaPng(fs.readFileSync(path.join(REPO_ROOT, file)));
      expect(decoded.width).toBe(size);
      expect(decoded.height).toBe(size);
      expect(decoded.colorType).toBe(6);

      const alphaAt = (x: number, y: number): number =>
        decoded.rgba[(y * decoded.width + x) * 4 + 3] ?? -1;

      expect(alphaAt(0, 0), `${file} top-left corner must be transparent`).toBe(0);
      expect(alphaAt(size - 1, 0), `${file} top-right corner must be transparent`).toBe(0);
      expect(alphaAt(0, size - 1), `${file} bottom-left corner must be transparent`).toBe(0);
      expect(
        alphaAt(size - 1, size - 1),
        `${file} bottom-right corner must be transparent`,
      ).toBe(0);
      expect(
        alphaAt(Math.floor(size / 2), Math.floor(size / 2)),
        `${file} center must be opaque`,
      ).toBe(255);
    }

    const ic10Png = extractIcnsChunk(
      fs.readFileSync(path.join(REPO_ROOT, 'apps/desktop/src-tauri/icons/icon.icns')),
      'ic10',
    );
    expect(ic10Png, 'icon.icns must include ic10 1024x1024 PNG chunk').not.toBeNull();
    const decodedIc10 = decodeRgbaPng(ic10Png as Buffer);
    expect(decodedIc10.width).toBe(1024);
    expect(decodedIc10.height).toBe(1024);
    expect(decodedIc10.colorType).toBe(6);
    const ic10AlphaAt = (x: number, y: number): number =>
      decodedIc10.rgba[(y * decodedIc10.width + x) * 4 + 3] ?? -1;
    expect(ic10AlphaAt(0, 0), 'ic10 top-left corner must be transparent').toBe(0);
    expect(ic10AlphaAt(1023, 0), 'ic10 top-right corner must be transparent').toBe(0);
    expect(ic10AlphaAt(0, 1023), 'ic10 bottom-left corner must be transparent').toBe(0);
    expect(ic10AlphaAt(1023, 1023), 'ic10 bottom-right corner must be transparent').toBe(0);
    expect(ic10AlphaAt(512, 512), 'ic10 center must be opaque').toBe(255);
  });
});
