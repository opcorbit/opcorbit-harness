/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Next.js 16 Commercial Build Adapter (`Grok P2-2` / `P1-05`):
 * Applies `outputFileTracingExcludes` parity to `instrumentation.js.nft.json`
 * (and any other server `.nft.json` trace files) under `OPCORBIT_BUILD_PROFILE=commercial`,
 * closing an upstream Next 16.5.3 Turbopack gap where `InstrumentationEndpoint::trace_result`
 * ignores `outputFileTracingExcludes` even when all App Router routes honor it.
 */

import fs from 'node:fs';
import path from 'node:path';

const COMMERCIAL_EXCLUDED_SEGMENTS = [
  '/packages/plane1-',
  '/packages/',
  '/app/cockpit/',
  '/app/api/plane1/',
  '/apps/',
  '/tests/',
];

function isExcludedCommercialTracePath(tracedRelPath) {
  const normalized = `/${String(tracedRelPath).replace(/\\/g, '/').replace(/^(\.\.\/)+/, '').replace(/^\.\//, '')}`;
  return COMMERCIAL_EXCLUDED_SEGMENTS.some((segment) => normalized.includes(segment));
}

function collectNftFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) {
    return acc;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectNftFiles(fullPath, acc);
    } else if (entry.isFile() && entry.name.endsWith('.nft.json')) {
      acc.push(fullPath);
    }
  }
  return acc;
}

/** @type {import('next').NextAdapter} */
const commercialNftAdapter = {
  name: 'opcorbit-commercial-nft-isolation',
  async onBuildComplete({ distDir }) {
    if (process.env.OPCORBIT_BUILD_PROFILE !== 'commercial') {
      return;
    }
    const nftFiles = collectNftFiles(distDir);
    for (const nftFile of nftFiles) {
      const raw = fs.readFileSync(nftFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed.files)) {
        continue;
      }
      const nextFiles = parsed.files.filter(
        (entry) => !isExcludedCommercialTracePath(entry),
      );
      if (nextFiles.length === parsed.files.length) {
        continue;
      }
      parsed.files = nextFiles;
      if (parsed.fileHashes && typeof parsed.fileHashes === 'object') {
        for (const key of Object.keys(parsed.fileHashes)) {
          if (isExcludedCommercialTracePath(key)) {
            delete parsed.fileHashes[key];
          }
        }
      }
      fs.writeFileSync(nftFile, `${JSON.stringify(parsed)}\n`, 'utf8');
    }
  },
};

export default commercialNftAdapter;
