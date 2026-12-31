#!/usr/bin/env node
/**
 * Deterministically generate OpcOrbit E4 B&W Tauri 2 desktop icons
 * (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns`, `icon.ico`)
 * from the locked self-contained master SVG in `src-tauri/icons/masters/`.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const iconsDir = path.join(desktopDir, 'src-tauri', 'icons');
const mastersDir = path.join(iconsDir, 'masters');
const tauriCliJs = path.join(desktopDir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');

const MASTER_VARIANTS = Object.freeze({
  black: {
    file: 'opcorbit-e4-appicon-black.svg',
    sha256: '254595d70c873f85ee8820c0f7a613748bda82cdc922181e06538023c6d3ae10',
  },
  white: {
    file: 'opcorbit-e4-appicon-white.svg',
    sha256: '912e49a1d60a1fd24935fc84eb51a50657e23e51eaf414b2077fb30ef4e39b71',
  },
});

const REQUIRED_ICONS = ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.icns', 'icon.ico'];
const PRESERVED_ENTRIES = new Set([...REQUIRED_ICONS, 'masters']);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICNS_MAGIC = Buffer.from('icns', 'ascii');
const ICO_MAGIC = Buffer.from([0x00, 0x00, 0x01, 0x00]);

function parseVariant(argv) {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  let variant = 'black';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--variant') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) throw new Error('Missing value for --variant');
      variant = next;
      i += 1;
    } else if (arg.startsWith('--variant=')) {
      variant = arg.slice('--variant='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(MASTER_VARIANTS, variant)) {
    throw new Error(`Unsupported --variant "${variant}" (expected "black" or "white")`);
  }
  return variant;
}

function verifyIcon(filePath, fileName) {
  const bytes = fs.readFileSync(filePath);
  if (bytes.length <= 200) throw new Error(`Icon ${fileName} too small (${bytes.length} B)`);
  if (fileName.endsWith('.png') && !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error(`Invalid PNG header for ${fileName}`);
  }
  if (fileName.endsWith('.icns') && !bytes.subarray(0, 4).equals(ICNS_MAGIC)) {
    throw new Error(`Invalid ICNS header for ${fileName}`);
  }
  if (fileName.endsWith('.ico') && !bytes.subarray(0, 4).equals(ICO_MAGIC)) {
    throw new Error(`Invalid ICO header for ${fileName}`);
  }
}

const variant = parseVariant(process.argv.slice(2));
const { file: masterFile, sha256: expectedSha } = MASTER_VARIANTS[variant];
const masterSvgPath = path.join(mastersDir, masterFile);
if (!fs.existsSync(masterSvgPath)) throw new Error(`Master SVG missing: ${masterSvgPath}`);
const actualSha = crypto.createHash('sha256').update(fs.readFileSync(masterSvgPath)).digest('hex');
if (actualSha !== expectedSha) {
  throw new Error(`Master SVG SHA-256 mismatch for ${masterFile}: ${actualSha} !== ${expectedSha}`);
}
if (!fs.existsSync(tauriCliJs)) {
  throw new Error(`Tauri CLI not found at ${tauriCliJs}; install desktop dependencies first`);
}

fs.mkdirSync(iconsDir, { recursive: true });
const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-e4-icons-'));
try {
  try {
    execFileSync(process.execPath, [tauriCliJs, 'icon', masterSvgPath, '-o', tmpOutDir], {
      cwd: desktopDir,
      stdio: 'pipe',
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : '';
    const detail = stderr || (err instanceof Error ? err.message : String(err));
    throw new Error(`Tauri icon generation failed: ${detail}`);
  }
  for (const file of REQUIRED_ICONS) {
    const src = path.join(tmpOutDir, file);
    if (!fs.existsSync(src)) throw new Error(`Missing Tauri icon output: ${file}`);
    verifyIcon(src, file);
  }
  for (const file of REQUIRED_ICONS) {
    fs.copyFileSync(path.join(tmpOutDir, file), path.join(iconsDir, file));
  }
  for (const entry of fs.readdirSync(iconsDir)) {
    if (!PRESERVED_ENTRIES.has(entry)) {
      fs.rmSync(path.join(iconsDir, entry), { recursive: true, force: true });
    }
  }
  console.log(`Generated OpcOrbit E4 (${variant}) icons (${REQUIRED_ICONS.join(', ')})`);
} finally {
  fs.rmSync(tmpOutDir, { recursive: true, force: true });
}
