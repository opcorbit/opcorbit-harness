#!/usr/bin/env node
/**
 * Deterministically generate clean, minimal OpcOrbit brand icon assets
 * required by Tauri 2 bundling (`32x32.png`, `128x128.png`, `128x128@2x.png`,
 * `icon.icns`, `icon.ico`) into `apps/desktop/src-tauri/icons/`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const iconsDir = path.join(desktopRoot, 'src-tauri', 'icons');
const tauriBin = path.join(desktopRoot, 'node_modules', '.bin', 'tauri');

const REQUIRED_ICONS = [
  '32x32.png',
  '128x128.png',
  '128x128@2x.png',
  'icon.icns',
  'icon.ico',
];

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function roundedBoxSdf(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

/**
 * Renders a crisp 512x512 RGBA OpcOrbit brand icon matching public/mark.svg
 * (deep indigo rounded squircle + orbital ring + teal tilted orbit + center node + satellite).
 */
function renderBrandPng(size = 512) {
  const rgba = Buffer.alloc(size * size * 4);
  const half = size / 2;
  const scale = size / 180;
  const theta = (28 * Math.PI) / 180;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);

  const blend = (dst, sr, sg, sb, sa) => {
    const a = sa;
    const da = dst[3] / 255;
    const outA = a + da * (1 - a);
    if (outA <= 1e-6) return;
    dst[0] = Math.round((sr * a + dst[0] * da * (1 - a)) / outA);
    dst[1] = Math.round((sg * a + dst[1] * da * (1 - a)) / outA);
    dst[2] = Math.round((sb * a + dst[2] * da * (1 - a)) / outA);
    dst[3] = Math.round(outA * 255);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5 - half) / scale;
      const py = (y + 0.5 - half) / scale;
      const pixel = [0, 0, 0, 0];

      // Background rounded tile: 164x164 rx=40 (#1C254A)
      const bgDist = roundedBoxSdf(px, py, 82, 82, 40);
      const bgAlpha = 1 - smoothstep(-0.6, 0.6, bgDist);
      if (bgAlpha > 0) {
        blend(pixel, 0x1c, 0x25, 0x4a, bgAlpha);
      }

      // Main ring: r=52 stroke=11 (#A6B6FF)
      const distCenter = Math.hypot(px, py);
      const ringDist = Math.abs(distCenter - 52) - 5.5;
      const ringAlpha = (1 - smoothstep(-0.6, 0.6, ringDist)) * bgAlpha;
      if (ringAlpha > 0) {
        blend(pixel, 0xa6, 0xb6, 0xff, ringAlpha);
      }

      // Tilted orbital ellipse: rx=68, ry=28, rotated -28deg, stroke=8 (#71B9B7)
      const ex = px * cosT - py * sinT;
      const ey = px * sinT + py * cosT;
      const norm = Math.hypot(ex / 68, ey / 28);
      const grad = Math.hypot(ex / (68 * 68), ey / (28 * 28)) || 1e-6;
      const ellipseDist = Math.abs(norm - 1) / grad - 4.0;
      const orbitAlpha = (1 - smoothstep(-0.6, 0.6, ellipseDist)) * bgAlpha;
      if (orbitAlpha > 0) {
        blend(pixel, 0x71, 0xb9, 0xb7, orbitAlpha);
      }

      // Center core: r=16 (#FFFFFF)
      const coreDist = distCenter - 16;
      const coreAlpha = (1 - smoothstep(-0.6, 0.6, coreDist)) * bgAlpha;
      if (coreAlpha > 0) {
        blend(pixel, 0xff, 0xff, 0xff, coreAlpha);
      }

      // Satellite node at (143 - 90 = 53, 61 - 90 = -29), r=9 (#FFFFFF)
      const satDist = Math.hypot(px - 53, py + 29) - 9;
      const satAlpha = (1 - smoothstep(-0.6, 0.6, satDist)) * bgAlpha;
      if (satAlpha > 0) {
        blend(pixel, 0xff, 0xff, 0xff, satAlpha);
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = pixel[0];
      rgba[idx + 1] = pixel[1];
      rgba[idx + 2] = pixel[2];
      rgba[idx + 3] = pixel[3];
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

fs.mkdirSync(iconsDir, { recursive: true });

if (!fs.existsSync(tauriBin)) {
  throw new Error(
    `Tauri CLI not found at ${tauriBin}; run corepack pnpm@10.33.3 install first`,
  );
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-icons-'));
try {
  const sourcePng = path.join(tmpDir, 'source.png');
  const outDir = path.join(tmpDir, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(sourcePng, renderBrandPng(512));

  execFileSync(tauriBin, ['icon', sourcePng, '-o', outDir], { stdio: 'ignore' });

  for (const file of REQUIRED_ICONS) {
    const src = path.join(outDir, file);
    if (!fs.existsSync(src)) {
      throw new Error(`Expected Tauri icon generator output missing: ${file}`);
    }
    fs.copyFileSync(src, path.join(iconsDir, file));
  }

  // Remove any unused extra PNGs left over from previous builds so icons/ stays minimal
  for (const entry of fs.readdirSync(iconsDir)) {
    if (!REQUIRED_ICONS.includes(entry)) {
      fs.rmSync(path.join(iconsDir, entry), { force: true });
    }
  }

  console.log(
    `Generated minimal OpcOrbit Tauri icons (${REQUIRED_ICONS.join(', ')}) in ${iconsDir}`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
