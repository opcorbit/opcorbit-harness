/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Gate 1 Mechanical Drift Guard for Frozen WB30 Core (9 Files: 8 src + 1 core.test.ts).
 * Baseline anchored at `origin/main@5a731c6f01be5ccce8c24cf991e6fd4a22fe2d31`.
 * Runs under both `pnpm run test:contracts` and `pnpm exec vitest run`.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const FROZEN_WB30_CORE_SRC_DIR =
  'packages/plane1-cockpit-runtime/src/wb30/core';
const FROZEN_WB30_CORE_TEST_DIR =
  'packages/plane1-cockpit-runtime/tests/wb30/core';

const FROZEN_WB30_CORE_SHA256: Readonly<Record<string, string>> = {
  'packages/plane1-cockpit-runtime/src/wb30/core/contracts.ts':
    'f1d9455dc8ddf1b94d018573d417bf8e1db950359f9df58884fe168c21be2961',
  'packages/plane1-cockpit-runtime/src/wb30/core/idempotency.ts':
    '0dabb6b7ff5302e922c1bb0df7f9383547b483f53b2f74f604e104aa418c391d',
  'packages/plane1-cockpit-runtime/src/wb30/core/index.ts':
    '9e1e906e207f07d51af20188372c9cb0c27024480350fa0b1acfc2e10bccafee',
  'packages/plane1-cockpit-runtime/src/wb30/core/ports.ts':
    'b10f11954086f9c515ae18256f14de1f2c26597c9f7d7d141fff9f4e4fb3420f',
  'packages/plane1-cockpit-runtime/src/wb30/core/schema.sql':
    'a0689f6b36e77da44e63333b9bf8bcc707c1c2e5e5662228e710f1681957ddb3',
  'packages/plane1-cockpit-runtime/src/wb30/core/schema.ts':
    'c27bf626d8e27599baae9a310513f0d1079954e7149c043222c09de54abc9a30',
  'packages/plane1-cockpit-runtime/src/wb30/core/system-clock.ts':
    '6f65b7aa25db013c27475866b3b670c321d7e98ea70bcbed9a76d37d5f9c03a2',
  'packages/plane1-cockpit-runtime/src/wb30/core/test-harness.ts':
    'cd3b1e408fe919175267dfd49f81dc42e5bce05d1c04b55300f003068485233e',
  'packages/plane1-cockpit-runtime/tests/wb30/core/core.test.ts':
    'aec1d7106f50c0d0d224832b2bc1c41b70a62cae5bda19bf87d24a709635fa75',
};

function sha256File(relPath: string): string {
  const bytes = fs.readFileSync(path.join(ROOT_DIR, relPath));
  return createHash('sha256').update(bytes).digest('hex');
}

function listImmediateEntries(relDir: string): string[] {
  return fs
    .readdirSync(path.join(ROOT_DIR, relDir), { withFileTypes: true })
    .map((entry) => {
      if (!entry.isFile()) {
        throw new Error(
          `Unexpected non-file entry in frozen directory ${relDir}: ${entry.name}`,
        );
      }
      return `${relDir}/${entry.name}`;
    })
    .sort();
}

describe('Gate 1 · Frozen W/core 9-File Baseline & Zero-Drift Guard', () => {
  it('enforces the exact 8+1=9 file inventory with zero added or deleted files', () => {
    const actualSrcFiles = listImmediateEntries(FROZEN_WB30_CORE_SRC_DIR);
    const actualTestFiles = listImmediateEntries(FROZEN_WB30_CORE_TEST_DIR);
    const actualAll = [...actualSrcFiles, ...actualTestFiles].sort();
    const expectedAll = Object.keys(FROZEN_WB30_CORE_SHA256).sort();

    expect(actualSrcFiles).toHaveLength(8);
    expect(actualTestFiles).toHaveLength(1);
    expect(actualAll).toEqual(expectedAll);
  });

  it('verifies exact byte-for-byte SHA-256 parity for all 9 frozen W/core files', () => {
    for (const [relPath, expectedSha256] of Object.entries(
      FROZEN_WB30_CORE_SHA256,
    )) {
      const actualSha256 = sha256File(relPath);
      expect(
        actualSha256,
        `Frozen W/core drift detected in ${relPath}`,
      ).toBe(expectedSha256);
    }
  });
});
