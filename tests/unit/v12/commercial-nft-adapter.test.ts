/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * P2-N3 Regression Tests for `scripts/commercial-nft-adapter.mjs`:
 * Verifies two-phase `.nft.json` commercial pruning across same-root symlinks,
 * cross-root symlinks (`rootIndex: -1` and `rootIndex: 0`), parallel `fileHashes`,
 * and full compatibility with Next 16.5.3 `mapNftFileEntries`.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const adapterModuleUrl = pathToFileURL(
  path.resolve(here, '../../../scripts/commercial-nft-adapter.mjs'),
).href;

interface CommercialNftAdapterModule {
  pruneNftDocument: (
    parsed: Record<string, unknown>,
    nftFilePath: string,
    projectDir: string,
  ) => boolean;
  inspectNftDocumentCommercialIsolation: (
    parsed: Record<string, unknown>,
    nftFilePath: string,
    projectDir: string,
    mapNftFileEntriesFn?: typeof mapNftFileEntries,
  ) => {
    leakedEntries: string[];
    integrityErrors: string[];
    mappedCount: number;
  };
}

async function loadAdapterModule(): Promise<CommercialNftAdapterModule> {
  return (await import(adapterModuleUrl)) as CommercialNftAdapterModule;
}

async function loadPruneNftDocument(): Promise<
  CommercialNftAdapterModule['pruneNftDocument']
> {
  const mod = await loadAdapterModule();
  return mod.pruneNftDocument;
}

const require = createRequire(import.meta.url);
const { mapNftFileEntries } = require('next/dist/build/nft') as {
  mapNftFileEntries: (
    nft: Record<string, unknown>,
    traceFilePath: string,
    baseRoot: string,
  ) => Array<{
    source: string;
    destination: string;
    hash?: string;
    symlinkTarget?: string;
    symlinkCrossesRoot: boolean;
  }>;
};

describe('commercial-nft-adapter two-phase symlink & file pruning (P2-N3)', () => {
  const repoRoot = '/virtual-repo';
  const nftPath = path.join(repoRoot, '.next', 'server', 'instrumentation.js.nft.json');

  it('removes same-root symlink source file, parallel hash, and tuple when symlink target is Plane 1 (zero orphan plain file)', async () => {
    const pruneNftDocument = await loadPruneNftDocument();
    const doc = {
      version: 1,
      files: [
        '../../alias.ts',
        '../../src/http/runtime-state.ts',
        '../../node_modules/pkg/link.js',
        '../../node_modules/pkg/real.js',
      ],
      fileHashes: ['hash-alias', 'hash-runtime', 'hash-link', 'hash-real'],
      symlinks: [
        [0, '../../packages/plane1-browser-ops/src/tools.ts'],
        [2, '../../node_modules/pkg/real.js'],
      ],
    };

    const mutated = pruneNftDocument(doc, nftPath, repoRoot);
    expect(mutated).toBe(true);

    // alias.ts (source of Plane 1 symlink) MUST be removed along with its hash and tuple!
    expect(doc.files).toEqual([
      '../../src/http/runtime-state.ts',
      '../../node_modules/pkg/link.js',
      '../../node_modules/pkg/real.js',
    ]);
    expect(doc.fileHashes).toEqual(['hash-runtime', 'hash-link', 'hash-real']);
    // Surviving valid symlink remapped cleanly from index 2 -> 1
    expect(doc.symlinks).toEqual([[1, '../../node_modules/pkg/real.js']]);

    const mapped = mapNftFileEntries(doc, nftPath, repoRoot);
    expect(mapped).toHaveLength(3);
    expect(mapped[0]).toMatchObject({
      destination: 'src/http/runtime-state.ts',
      hash: 'hash-runtime',
      symlinkTarget: undefined,
    });
    expect(mapped[1]).toMatchObject({
      destination: 'node_modules/pkg/link.js',
      hash: 'hash-link',
      symlinkTarget: 'node_modules/pkg/real.js',
      symlinkCrossesRoot: false,
    });
    expect(mapped[2]).toMatchObject({
      destination: 'node_modules/pkg/real.js',
      hash: 'hash-real',
      symlinkTarget: undefined,
    });
  });

  it('removes cross-root symlinks targeting Plane 1 via rootIndex=-1 and rootIndex=0 while preserving valid cross-root symlinks', async () => {
    const pruneNftDocument = await loadPruneNftDocument();
    const doc = {
      version: 1,
      files: [
        '../../safe-root-file.js',
        '../../root-link-to-plane1-via-addroot.js',
        '../../root-link-to-valid-addroot.js',
      ],
      fileHashes: ['h-root-0', 'h-root-1', 'h-root-2'],
      symlinks: [
        // Points into additionalRoots[0] (repoRoot/packages) -> resolves to packages/plane1-cockpit-runtime/src/server.ts (EXCLUDED!)
        [1, 'plane1-cockpit-runtime/src/server.ts', 0],
        // Points into additionalRoots[1] (repoRoot/node_modules) -> resolves to node_modules/zod/index.js (KEPT!)
        [2, 'zod/index.js', 1],
      ],
      additionalRoots: [
        {
          name: 'pkg-root',
          path: '../../packages',
          files: [
            'plane1-cockpit-runtime/src/server.ts',
          ],
          fileHashes: ['h-add0-0'],
          symlinks: [],
        },
        {
          name: 'nm-root',
          path: '../../node_modules',
          files: [
            'link-back-to-plane1.js',
            'zod/index.js',
            'zod-alias.js',
          ],
          fileHashes: ['h-add1-0', 'h-add1-1', 'h-add1-2'],
          symlinks: [
            // Cross-root back to traceDir (rootIndex = -1) pointing to app/cockpit/page.plane1.tsx (EXCLUDED!)
            [0, '../../app/cockpit/page.plane1.tsx', -1],
            // Same-root valid symlink inside additionalRoots[1] (KEPT, remapped 2 -> 1!)
            [2, 'zod/index.js'],
          ],
        },
      ],
    };

    const mutated = pruneNftDocument(doc, nftPath, repoRoot);
    expect(mutated).toBe(true);

    // Root list dropped index 1 (cross-root symlink into Plane 1) and remapped index 2 -> 1
    expect(doc.files).toEqual([
      '../../safe-root-file.js',
      '../../root-link-to-valid-addroot.js',
    ]);
    expect(doc.fileHashes).toEqual(['h-root-0', 'h-root-2']);
    expect(doc.symlinks).toEqual([[1, 'zod/index.js', 1]]);

    // additionalRoots[0] had its Plane 1 file removed
    expect(doc.additionalRoots[0]!.files).toEqual([]);
    expect(doc.additionalRoots[0]!.fileHashes).toEqual([]);

    // additionalRoots[1] dropped index 0 (rootIndex=-1 symlink targeting app/cockpit) and remapped index 2 -> 1
    expect(doc.additionalRoots[1]!.files).toEqual(['zod/index.js', 'zod-alias.js']);
    expect(doc.additionalRoots[1]!.fileHashes).toEqual(['h-add1-1', 'h-add1-2']);
    expect(doc.additionalRoots[1]!.symlinks).toEqual([[1, 'zod/index.js']]);

    // Verify Next 16's own mapNftFileEntries maps every surviving entry cleanly with exact hashes & targets
    const mapped = mapNftFileEntries(doc, nftPath, repoRoot);
    expect(mapped).toHaveLength(4);
    expect(
      mapped.some(
        (m) =>
          m.destination.includes('plane1') ||
          m.destination.includes('cockpit') ||
          (m.symlinkTarget ?? '').includes('plane1') ||
          (m.symlinkTarget ?? '').includes('cockpit'),
      ),
    ).toBe(false);

    const rootValidLink = mapped.find(
      (m) => m.destination === 'root-link-to-valid-addroot.js',
    );
    expect(rootValidLink).toMatchObject({
      hash: 'h-root-2',
      symlinkCrossesRoot: true,
      symlinkTarget: 'next_additional_roots/nm-root/zod/index.js',
    });

    const nmValidLink = mapped.find(
      (m) => m.destination === 'next_additional_roots/nm-root/zod-alias.js',
    );
    expect(nmValidLink).toMatchObject({
      hash: 'h-add1-2',
      symlinkCrossesRoot: false,
      symlinkTarget: 'next_additional_roots/nm-root/zod/index.js',
    });
  });

  it('prunes & flags slashless excluded directory symlinks (same-root, rootIndex=0, rootIndex=-1) and object fileHashes while preserving neighboring legal directories (P2-N3 R5)', async () => {
    const { pruneNftDocument, inspectNftDocumentCommercialIsolation } =
      await loadAdapterModule();

    // 1) Exact Codex R5 cross-root counterexample: additionalRoots[0].path = '../../app', symlink [0, 'cockpit', 0]
    const crossRootDirDoc = {
      version: 1,
      files: ['../../alias'],
      fileHashes: ['hash-alias'],
      symlinks: [[0, 'cockpit', 0]],
      additionalRoots: [
        {
          name: 'ui-root',
          path: '../../app',
          files: [],
          fileHashes: [],
          symlinks: [],
        },
      ],
    };
    const beforeCrossAudit = inspectNftDocumentCommercialIsolation(
      crossRootDirDoc,
      nftPath,
      repoRoot,
      mapNftFileEntries,
    );
    expect(beforeCrossAudit.leakedEntries.length).toBeGreaterThan(0);
    expect(beforeCrossAudit.leakedEntries[0]).toContain('app/cockpit');

    expect(pruneNftDocument(crossRootDirDoc, nftPath, repoRoot)).toBe(true);
    expect(crossRootDirDoc.files).toEqual([]);
    expect(crossRootDirDoc.fileHashes).toEqual([]);
    expect(crossRootDirDoc.symlinks).toEqual([]);

    const afterCrossAudit = inspectNftDocumentCommercialIsolation(
      crossRootDirDoc,
      nftPath,
      repoRoot,
      mapNftFileEntries,
    );
    expect(afterCrossAudit.leakedEntries).toEqual([]);
    expect(afterCrossAudit.integrityErrors).toEqual([]);
    expect(afterCrossAudit.mappedCount).toBe(0);

    // 2) Same-root slashless directory symlinks + reverse rootIndex=-1 + object fileHashes + chained symlink
    const mixedDirDoc = {
      version: 1,
      files: [
        '../../alias-cockpit',
        '../../alias-api-plane1',
        '../../alias-plane1-pkg',
        '../../alias-desktop',
        '../../alias-mobile',
        '../../alias-tests',
        '../../alias-chained-outer',
        '../../src/keep.ts',
      ],
      fileHashes: {
        '../../alias-cockpit': 'h-cockpit',
        '../../alias-api-plane1': 'h-api-plane1',
        '../../alias-plane1-pkg': 'h-plane1-pkg',
        '../../alias-desktop': 'h-desktop',
        '../../alias-mobile': 'h-mobile',
        '../../alias-tests': 'h-tests',
        '../../alias-chained-outer': 'h-chained',
        '../../src/keep.ts': 'h-keep',
      } as Record<string, string>,
      symlinks: [
        [0, '../../app/cockpit'],
        [1, '../../app/api/plane1'],
        [2, '../../packages/plane1-cockpit-runtime'],
        [3, '../../apps/desktop'],
        [4, '../../apps/mobile'],
        [5, '../../tests'],
        [6, '../../alias-cockpit'],
      ],
      additionalRoots: [
        {
          name: 'nm-root',
          path: '../../node_modules',
          files: ['link-to-plane1-dir', 'zod/index.js'],
          fileHashes: ['h-nm-0', 'h-nm-1'],
          symlinks: [[0, '../../app/api/plane1', -1]],
        },
      ],
    };

    const beforeMixedAudit = inspectNftDocumentCommercialIsolation(
      mixedDirDoc,
      nftPath,
      repoRoot,
      mapNftFileEntries,
    );
    expect(beforeMixedAudit.leakedEntries.length).toBeGreaterThanOrEqual(7);

    expect(pruneNftDocument(mixedDirDoc, nftPath, repoRoot)).toBe(true);
    expect(mixedDirDoc.files).toEqual(['../../src/keep.ts']);
    // Object fileHashes MUST delete all removed symlink source keys while keeping surviving keys
    expect(mixedDirDoc.fileHashes).toEqual({ '../../src/keep.ts': 'h-keep' });
    expect(mixedDirDoc.symlinks).toEqual([]);
    expect(mixedDirDoc.additionalRoots[0]!.files).toEqual(['zod/index.js']);
    expect(mixedDirDoc.additionalRoots[0]!.fileHashes).toEqual(['h-nm-1']);
    expect(mixedDirDoc.additionalRoots[0]!.symlinks).toEqual([]);

    const afterMixedAudit = inspectNftDocumentCommercialIsolation(
      mixedDirDoc,
      nftPath,
      repoRoot,
      mapNftFileEntries,
    );
    expect(afterMixedAudit.leakedEntries).toEqual([]);
    expect(afterMixedAudit.integrityErrors).toEqual([]);
    expect(afterMixedAudit.mappedCount).toBe(2);

    // 3) Negative control: neighboring legal directories MUST be preserved untouched!
    const neighboringLegalDoc = {
      version: 1,
      files: [
        '../../app/cockpit-public/page.tsx',
        '../../app/api/plane10/route.ts',
        '../../apps/desktop-docs/guide.md',
        '../../link-cockpit-public',
        '../../link-plane10',
        '../../link-desktop-docs',
      ],
      fileHashes: ['h0', 'h1', 'h2', 'h3', 'h4', 'h5'],
      symlinks: [
        [3, '../../app/cockpit-public'],
        [4, 'plane10', 0],
        [5, '../../apps/desktop-docs'],
      ],
      additionalRoots: [
        {
          name: 'api-root',
          path: '../../app/api',
          files: ['plane10/route.ts'],
          fileHashes: ['h-api-0'],
          symlinks: [],
        },
      ],
    };

    const beforeLegalAudit = inspectNftDocumentCommercialIsolation(
      neighboringLegalDoc,
      nftPath,
      repoRoot,
      mapNftFileEntries,
    );
    expect(beforeLegalAudit.leakedEntries).toEqual([]);
    expect(beforeLegalAudit.integrityErrors).toEqual([]);

    expect(pruneNftDocument(neighboringLegalDoc, nftPath, repoRoot)).toBe(false);
    expect(neighboringLegalDoc.files).toHaveLength(6);
    expect(neighboringLegalDoc.fileHashes).toHaveLength(6);
    expect(neighboringLegalDoc.symlinks).toEqual([
      [3, '../../app/cockpit-public'],
      [4, 'plane10', 0],
      [5, '../../apps/desktop-docs'],
    ]);
  });
});
