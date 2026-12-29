/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Next.js 16 Commercial Build Adapter (`Grok P2-2`, `Grok P2-3`, `P1-05`):
 * Applies `outputFileTracingExcludes` parity to `instrumentation.js.nft.json`
 * (and any other server `.nft.json` trace files) under `OPCORBIT_BUILD_PROFILE=commercial`,
 * closing an upstream Next 16.5.3 Turbopack gap where `InstrumentationEndpoint::trace_result`
 * ignores `outputFileTracingExcludes` even when all App Router routes honor it.
 *
 * Strictly preserves Next 16 `.nft.json` metadata invariants (`next/dist/build/nft.js`):
 * - Filters parallel `fileHashes` array by identical index (`fileHashes.length === files.length`),
 * - Remaps sorted `symlinks` tuples `[fileIndex, target, rootIndex?]` via `oldIndex -> newIndex`
 *   (dropping entries whose file or target was excluded),
 * - Anchors exclusions to project-root relative paths so `node_modules/*` dependencies are never harmed.
 */

import fs from 'node:fs';
import path from 'node:path';

const COMMERCIAL_EXCLUDED_ROOT_PREFIXES = [
  'packages/plane1-',
  'packages/',
  'app/cockpit/',
  'app/api/plane1/',
  'apps/',
  'tests/',
];

function isExcludedCommercialTracePath(tracedRelPath, baseDir, projectDir) {
  const raw = String(tracedRelPath).replace(/\\/g, '/');
  let repoRel = '';
  if (baseDir && projectDir) {
    const absTarget = path.resolve(baseDir, raw);
    repoRel = path.relative(projectDir, absTarget).replace(/\\/g, '/');
  } else {
    repoRel = raw.replace(/^(\.\.\/)+/, '').replace(/^\.\//, '');
  }
  if (!repoRel || repoRel.startsWith('../') || repoRel.startsWith('node_modules/')) {
    return false;
  }
  return COMMERCIAL_EXCLUDED_ROOT_PREFIXES.some((prefix) =>
    repoRel.startsWith(prefix),
  );
}

function pruneNftFileList(list, listBaseDir, projectDir) {
  if (!list || !Array.isArray(list.files)) {
    return false;
  }
  const origFiles = list.files;
  const hasArrayHashes = Array.isArray(list.fileHashes);
  const hasObjHashes =
    !hasArrayHashes &&
    list.fileHashes !== null &&
    typeof list.fileHashes === 'object';
  const origSymlinks = Array.isArray(list.symlinks) ? list.symlinks : null;

  const nextFiles = [];
  const nextArrayHashes = hasArrayHashes ? [] : null;
  const oldToNewIndex = new Map();

  for (let oldIdx = 0; oldIdx < origFiles.length; oldIdx += 1) {
    const fileEntry = origFiles[oldIdx];
    if (isExcludedCommercialTracePath(fileEntry, listBaseDir, projectDir)) {
      continue;
    }
    const newIdx = nextFiles.length;
    oldToNewIndex.set(oldIdx, newIdx);
    nextFiles.push(fileEntry);
    if (nextArrayHashes !== null) {
      nextArrayHashes.push(list.fileHashes[oldIdx]);
    }
  }

  let changed = nextFiles.length !== origFiles.length;
  let nextSymlinks = origSymlinks;
  if (origSymlinks !== null) {
    const remapped = [];
    for (const tuple of origSymlinks) {
      if (!Array.isArray(tuple) || tuple.length < 2) {
        continue;
      }
      const [oldIdx, target, rootIndex] = tuple;
      const mappedIdx = oldToNewIndex.get(oldIdx);
      if (mappedIdx === undefined) {
        changed = true;
        continue;
      }
      if (
        rootIndex === undefined &&
        isExcludedCommercialTracePath(target, listBaseDir, projectDir)
      ) {
        changed = true;
        continue;
      }
      if (mappedIdx !== oldIdx) {
        changed = true;
      }
      remapped.push(
        rootIndex !== undefined
          ? [mappedIdx, target, rootIndex]
          : [mappedIdx, target],
      );
    }
    nextSymlinks = remapped;
  }

  if (!changed && !hasObjHashes) {
    return false;
  }

  list.files = nextFiles;
  if (nextArrayHashes !== null) {
    list.fileHashes = nextArrayHashes;
  } else if (hasObjHashes) {
    for (const key of Object.keys(list.fileHashes)) {
      if (isExcludedCommercialTracePath(key, listBaseDir, projectDir)) {
        delete list.fileHashes[key];
        changed = true;
      }
    }
  }
  if (nextSymlinks !== null) {
    list.symlinks = nextSymlinks;
  }
  return changed;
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
  async onBuildComplete({ distDir, projectDir }) {
    if (process.env.OPCORBIT_BUILD_PROFILE !== 'commercial') {
      return;
    }
    const resolvedProjectDir = projectDir
      ? path.resolve(projectDir)
      : path.resolve(distDir, '..');
    const nftFiles = collectNftFiles(distDir);
    for (const nftFile of nftFiles) {
      const raw = fs.readFileSync(nftFile, 'utf8');
      const parsed = JSON.parse(raw);
      const traceDir = path.dirname(nftFile);
      let mutated = pruneNftFileList(parsed, traceDir, resolvedProjectDir);
      if (Array.isArray(parsed.additionalRoots)) {
        for (const rootEntry of parsed.additionalRoots) {
          if (rootEntry && typeof rootEntry === 'object') {
            const rootDir =
              typeof rootEntry.path === 'string'
                ? path.resolve(traceDir, rootEntry.path)
                : traceDir;
            if (pruneNftFileList(rootEntry, rootDir, resolvedProjectDir)) {
              mutated = true;
            }
          }
        }
      }
      if (mutated) {
        fs.writeFileSync(nftFile, `${JSON.stringify(parsed)}\n`, 'utf8');
      }
    }
  },
};

export default commercialNftAdapter;
