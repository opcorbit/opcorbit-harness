/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Next.js 16 Commercial Build Adapter (`Grok P2-2`, `Grok P2-3`, `P1-05`, `P2-N3`):
 * Applies `outputFileTracingExcludes` parity to `instrumentation.js.nft.json`
 * (and any other server `.nft.json` trace files) under `OPCORBIT_BUILD_PROFILE=commercial`,
 * closing an upstream Next 16.5.3 Turbopack gap where `InstrumentationEndpoint::trace_result`
 * ignores `outputFileTracingExcludes` even when all App Router routes honor it.
 *
 * Two-phase strict Next 16 `.nft.json` pruning (`next/dist/build/nft.js` L74-103):
 * - Phase 1: Inspect `files` AND `symlinks` (resolving symlink targets across both same-root
 *   and cross-root `rootIndex` per Next's `nft.js:95-98`). Whenever a symlink's source OR its
 *   resolved target hits an excluded commercial path, add the symlink's source `fileIndex` to
 *   `excludedIndices` so source file, parallel hash, and symlink tuple are removed atomically
 *   (zero orphan plain-file residue!).
 * - Phase 2: Filter `files` and parallel `fileHashes` by `excludedIndices`, build `oldIdx -> newIdx`,
 *   and remap all surviving `symlinks` tuples in strictly ascending order.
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

export function isExcludedCommercialTracePath(tracedRelPath, baseDir, projectDir) {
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

function resolveRootBaseDir(rootIndex, traceDir, additionalRoots) {
  if (rootIndex === undefined || rootIndex === null || rootIndex === -1) {
    return traceDir;
  }
  if (
    Number.isInteger(rootIndex) &&
    rootIndex >= 0 &&
    rootIndex < additionalRoots.length &&
    typeof additionalRoots[rootIndex]?.path === 'string'
  ) {
    return path.resolve(traceDir, additionalRoots[rootIndex].path);
  }
  return traceDir;
}

function pruneNftFileList(list, currentRootIndex, traceDir, additionalRoots, projectDir) {
  if (!list || !Array.isArray(list.files)) {
    return false;
  }
  const listBaseDir = resolveRootBaseDir(currentRootIndex, traceDir, additionalRoots);
  const origFiles = list.files;
  const hasArrayHashes = Array.isArray(list.fileHashes);
  const hasObjHashes =
    !hasArrayHashes &&
    list.fileHashes !== null &&
    typeof list.fileHashes === 'object';
  const origSymlinks = Array.isArray(list.symlinks) ? list.symlinks : null;

  // Phase 1: Collect every excluded file index — both directly excluded source files AND
  // symlinks whose resolved target (same-root or cross-root via rootIndex) is excluded.
  const excludedIndices = new Set();
  for (let oldIdx = 0; oldIdx < origFiles.length; oldIdx += 1) {
    if (isExcludedCommercialTracePath(origFiles[oldIdx], listBaseDir, projectDir)) {
      excludedIndices.add(oldIdx);
    }
  }
  if (origSymlinks !== null) {
    for (const tuple of origSymlinks) {
      if (!Array.isArray(tuple) || tuple.length < 2) {
        continue;
      }
      const [oldIdx, target, explicitTargetRootIndex] = tuple;
      if (!Number.isInteger(oldIdx) || oldIdx < 0 || oldIdx >= origFiles.length) {
        continue;
      }
      const effectiveTargetRootIndex =
        explicitTargetRootIndex !== undefined ? explicitTargetRootIndex : currentRootIndex;
      const targetBaseDir = resolveRootBaseDir(
        effectiveTargetRootIndex,
        traceDir,
        additionalRoots,
      );
      if (isExcludedCommercialTracePath(target, targetBaseDir, projectDir)) {
        excludedIndices.add(oldIdx);
      }
    }
  }

  // Phase 2: Filter files & parallel fileHashes atomically, build oldIdx -> newIdx, remap surviving symlinks.
  const nextFiles = [];
  const nextArrayHashes = hasArrayHashes ? [] : null;
  const oldToNewIndex = new Map();

  for (let oldIdx = 0; oldIdx < origFiles.length; oldIdx += 1) {
    if (excludedIndices.has(oldIdx)) {
      continue;
    }
    const newIdx = nextFiles.length;
    oldToNewIndex.set(oldIdx, newIdx);
    nextFiles.push(origFiles[oldIdx]);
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
        changed = true;
        continue;
      }
      const [oldIdx, target, explicitTargetRootIndex] = tuple;
      const mappedIdx = oldToNewIndex.get(oldIdx);
      if (mappedIdx === undefined) {
        changed = true;
        continue;
      }
      if (mappedIdx !== oldIdx) {
        changed = true;
      }
      remapped.push(
        explicitTargetRootIndex !== undefined
          ? [mappedIdx, target, explicitTargetRootIndex]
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

/**
 * Applies two-phase commercial Plane 1 exclusion to an in-memory `.nft.json` object
 * (both root trace list and `additionalRoots`), preserving Next 16 `mapNftFileEntries` parity.
 */
export function pruneNftDocument(parsed, nftFilePath, projectDir) {
  const traceDir = path.dirname(nftFilePath);
  const additionalRoots = Array.isArray(parsed.additionalRoots)
    ? parsed.additionalRoots
    : [];
  let mutated = pruneNftFileList(parsed, -1, traceDir, additionalRoots, projectDir);
  for (let rootIdx = 0; rootIdx < additionalRoots.length; rootIdx += 1) {
    const rootEntry = additionalRoots[rootIdx];
    if (rootEntry && typeof rootEntry === 'object') {
      if (
        pruneNftFileList(rootEntry, rootIdx, traceDir, additionalRoots, projectDir)
      ) {
        mutated = true;
      }
    }
  }
  return mutated;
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
      if (pruneNftDocument(parsed, nftFile, resolvedProjectDir)) {
        fs.writeFileSync(nftFile, `${JSON.stringify(parsed)}\n`, 'utf8');
      }
    }
  },
};

export default commercialNftAdapter;
