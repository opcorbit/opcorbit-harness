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

const PLANE1_PACKAGE_DIR_RE = /^packages\/plane1-[^/]+(\/|$)/;

/**
 * Normalizes a repo-relative path (stripping leading `./` and trailing `/`) and checks
 * whether it matches an excluded commercial directory (exact directory itself OR child path),
 * while strictly preserving neighboring legal directories such as `app/cockpit-public`,
 * `app/api/plane10`, or `apps/desktop-docs`.
 */
export function isExcludedCommercialRepoRelPath(repoRelRaw) {
  const rel = String(repoRelRaw ?? '')
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith('../') ||
    rel === 'node_modules' ||
    rel.startsWith('node_modules/')
  ) {
    return false;
  }
  return (
    rel === 'app/cockpit' ||
    rel.startsWith('app/cockpit/') ||
    rel === 'app/api/plane1' ||
    rel.startsWith('app/api/plane1/') ||
    rel === 'packages' ||
    PLANE1_PACKAGE_DIR_RE.test(rel) ||
    rel === 'apps' ||
    rel === 'apps/desktop' ||
    rel.startsWith('apps/desktop/') ||
    rel === 'apps/mobile' ||
    rel.startsWith('apps/mobile/') ||
    rel === 'tests' ||
    rel.startsWith('tests/')
  );
}

export function resolveTracePathToRepoRel(tracedRelPath, baseDir, projectDir) {
  const raw = String(tracedRelPath ?? '').replace(/\\/g, '/');
  if (baseDir && projectDir) {
    const absTarget = path.resolve(baseDir, raw);
    return path.relative(projectDir, absTarget).replace(/\\/g, '/');
  }
  return raw.replace(/^(\.\.\/)+/, '').replace(/^(\.\/)+/, '');
}

export function isExcludedCommercialTracePath(tracedRelPath, baseDir, projectDir) {
  const repoRel = resolveTracePathToRepoRel(tracedRelPath, baseDir, projectDir);
  return isExcludedCommercialRepoRelPath(repoRel);
}

export function resolveRootBaseDir(rootIndex, traceDir, additionalRoots) {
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
  // symlinks whose resolved target (same-root or cross-root via rootIndex, including slashless
  // excluded directory targets and chained symlinks) hits an excluded commercial path.
  const excludedIndices = new Set();
  const excludedAbsPaths = new Set();
  const markExcluded = (oldIdx) => {
    if (excludedIndices.has(oldIdx)) return false;
    excludedIndices.add(oldIdx);
    excludedAbsPaths.add(path.resolve(listBaseDir, String(origFiles[oldIdx] ?? '')));
    return true;
  };
  for (let oldIdx = 0; oldIdx < origFiles.length; oldIdx += 1) {
    if (isExcludedCommercialTracePath(origFiles[oldIdx], listBaseDir, projectDir)) {
      markExcluded(oldIdx);
    }
  }
  if (origSymlinks !== null) {
    let added = true;
    while (added) {
      added = false;
      for (const tuple of origSymlinks) {
        if (!Array.isArray(tuple) || tuple.length < 2) {
          continue;
        }
        const [oldIdx, target, explicitTargetRootIndex] = tuple;
        if (
          !Number.isInteger(oldIdx) ||
          oldIdx < 0 ||
          oldIdx >= origFiles.length ||
          excludedIndices.has(oldIdx)
        ) {
          continue;
        }
        const effectiveTargetRootIndex =
          explicitTargetRootIndex !== undefined ? explicitTargetRootIndex : currentRootIndex;
        const targetBaseDir = resolveRootBaseDir(
          effectiveTargetRootIndex,
          traceDir,
          additionalRoots,
        );
        const absTarget = path.resolve(targetBaseDir, String(target ?? ''));
        if (
          excludedAbsPaths.has(absTarget) ||
          isExcludedCommercialTracePath(target, targetBaseDir, projectDir)
        ) {
          if (markExcluded(oldIdx)) {
            added = true;
          }
        }
      }
    }
  }

  // Phase 2: Filter files & parallel fileHashes atomically, build oldIdx -> newIdx, remap surviving symlinks.
  const nextFiles = [];
  const nextArrayHashes = hasArrayHashes ? [] : null;
  const oldToNewIndex = new Map();
  const removedFileKeys = new Set();

  for (let oldIdx = 0; oldIdx < origFiles.length; oldIdx += 1) {
    if (excludedIndices.has(oldIdx)) {
      removedFileKeys.add(origFiles[oldIdx]);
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
      if (
        removedFileKeys.has(key) ||
        isExcludedCommercialTracePath(key, listBaseDir, projectDir)
      ) {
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
 * Audits an `.nft.json` document (root + all `additionalRoots`) for commercial Plane 1 leaks
 * and metadata integrity. Resolves EVERY file and symlink tuple (same-root, `rootIndex = -1`,
 * and `rootIndex >= 0`) to project-relative paths per Next 16 `nft.js:95-98` rules instead of
 * relying only on mapped `next_additional_roots/...` names.
 */
export function inspectNftDocumentCommercialIsolation(
  parsed,
  nftFilePath,
  projectDir,
  mapNftFileEntriesFn,
) {
  const relNftPath = path.relative(projectDir, nftFilePath).replace(/\\/g, '/');
  const traceDir = path.dirname(nftFilePath);
  const additionalRoots = Array.isArray(parsed?.additionalRoots)
    ? parsed.additionalRoots
    : [];
  const leakedEntries = [];
  const integrityErrors = [];
  let mappedCount = 0;

  const inspectList = (label, list, currentRootIndex) => {
    const listBaseDir = resolveRootBaseDir(currentRootIndex, traceDir, additionalRoots);
    const files = Array.isArray(list?.files) ? list.files : [];
    const fileSet = new Set(files);

    for (const traced of files) {
      const repoRel = resolveTracePathToRepoRel(traced, listBaseDir, projectDir);
      if (isExcludedCommercialRepoRelPath(repoRel)) {
        leakedEntries.push(`${relNftPath} (${label}.files) -> ${repoRel}`);
      }
    }

    if (Array.isArray(list?.fileHashes)) {
      if (list.fileHashes.length !== files.length) {
        integrityErrors.push(
          `${relNftPath} (${label}): fileHashes.length (${list.fileHashes.length}) !== files.length (${files.length})`,
        );
      }
    } else if (list?.fileHashes && typeof list.fileHashes === 'object') {
      for (const k of Object.keys(list.fileHashes)) {
        const repoRel = resolveTracePathToRepoRel(k, listBaseDir, projectDir);
        if (isExcludedCommercialRepoRelPath(repoRel)) {
          leakedEntries.push(`${relNftPath} (${label}.fileHashes) -> ${repoRel}`);
        } else if (!fileSet.has(k)) {
          integrityErrors.push(
            `${relNftPath} (${label}.fileHashes): orphan hash key not in files (${k})`,
          );
        }
      }
    }

    if (Array.isArray(list?.symlinks)) {
      let prevIdx = -1;
      for (const tuple of list.symlinks) {
        if (!Array.isArray(tuple) || tuple.length < 2) {
          integrityErrors.push(
            `${relNftPath} (${label}): invalid symlink tuple ${JSON.stringify(tuple)}`,
          );
          continue;
        }
        const [idx, target, explicitTargetRootIndex] = tuple;
        if (!Number.isInteger(idx) || idx < 0 || idx >= files.length) {
          integrityErrors.push(
            `${relNftPath} (${label}): symlink index ${idx} out of bounds [0, ${files.length})`,
          );
          continue;
        }
        if (idx <= prevIdx) {
          integrityErrors.push(
            `${relNftPath} (${label}): symlinks not strictly sorted (${idx} after ${prevIdx})`,
          );
        }
        prevIdx = idx;

        const sourceRepoRel = resolveTracePathToRepoRel(
          files[idx],
          listBaseDir,
          projectDir,
        );
        if (isExcludedCommercialRepoRelPath(sourceRepoRel)) {
          leakedEntries.push(
            `${relNftPath} (${label}.symlinks.source) -> ${sourceRepoRel}`,
          );
        }

        const effectiveTargetRootIndex =
          explicitTargetRootIndex !== undefined ? explicitTargetRootIndex : currentRootIndex;
        const targetBaseDir = resolveRootBaseDir(
          effectiveTargetRootIndex,
          traceDir,
          additionalRoots,
        );
        const targetRepoRel = resolveTracePathToRepoRel(
          target,
          targetBaseDir,
          projectDir,
        );
        if (isExcludedCommercialRepoRelPath(targetRepoRel)) {
          leakedEntries.push(
            `${relNftPath} (${label}.symlinks.target) -> ${sourceRepoRel} => ${targetRepoRel}`,
          );
        }
      }
    }
  };

  inspectList('root', parsed, -1);
  additionalRoots.forEach((rootList, idx) => {
    if (rootList && typeof rootList === 'object') {
      inspectList(`additionalRoots[${idx}]`, rootList, idx);
    }
  });

  if (typeof mapNftFileEntriesFn === 'function') {
    try {
      const mapped = mapNftFileEntriesFn(parsed, nftFilePath, projectDir);
      for (const item of mapped) {
        const destNorm = String(item.destination ?? '').replace(/\\/g, '/');
        const linkNorm = item.symlinkTarget
          ? String(item.symlinkTarget).replace(/\\/g, '/')
          : '';
        if (
          isExcludedCommercialRepoRelPath(destNorm) ||
          (linkNorm && isExcludedCommercialRepoRelPath(linkNorm))
        ) {
          leakedEntries.push(
            `${relNftPath} (mapped) -> ${destNorm}${linkNorm ? ` => ${linkNorm}` : ''}`,
          );
        }
      }
      mappedCount = mapped.length;
    } catch (err) {
      integrityErrors.push(
        `${relNftPath}: mapNftFileEntries threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { leakedEntries, integrityErrors, mappedCount };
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
