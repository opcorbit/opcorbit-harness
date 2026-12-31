/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Gate 1 Verification for `db/migrations/0006_wb30_base.sql`.
 * Enforces exact byte-for-byte DDL body parity (`Buffer.equals`) with
 * `packages/plane1-cockpit-runtime/src/wb30/migrations.sql`, strict additive
 * idempotency (`IF NOT EXISTS`), zero destructive DDL, and mutation-detection negatives.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

function stripSqlComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractCreatedTables(sql: string): string[] {
  const matches = [
    ...stripSqlComments(sql).matchAll(
      /\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi,
    ),
  ];
  return matches.map((m) => m[1]!.toLowerCase()).sort();
}

/**
 * Verifies that `migration0006Raw` consists ONLY of:
 * 1. Whitelisted leading comment lines (`-- ...` or blank lines) + `BEGIN;\n\n`
 * 2. Exact byte-for-byte body equal to `sourceMigrationsRaw` (`Buffer.equals`)
 * 3. Trailing `\nCOMMIT;\n`
 * 4. Strictly additive idempotent DDL (zero DROP/ALTER/TRUNCATE/DELETE; all CREATE use IF NOT EXISTS)
 */
export function verifyMigration0006Content(
  migration0006Raw: Buffer,
  sourceMigrationsRaw: Buffer,
): { readonly tableCount: number } {
  const text = migration0006Raw.toString('utf8');
  const beginMarker = 'BEGIN;\n';
  const commitSuffix = '\nCOMMIT;\n';

  const beginIdx = text.indexOf(beginMarker);
  if (beginIdx === -1) {
    throw new Error('0006_wb30_base.sql missing expected "BEGIN;\\n" wrapper');
  }
  const headerPart = text.slice(0, beginIdx);
  for (const line of headerPart.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && !trimmed.startsWith('--')) {
      throw new Error(
        `Unexpected non-comment header line before BEGIN;: "${trimmed}"`,
      );
    }
  }
  if (!text.endsWith(commitSuffix)) {
    throw new Error('0006_wb30_base.sql must end with "\\nCOMMIT;\\n"');
  }

  const bodyText = text.slice(
    beginIdx + beginMarker.length,
    text.length - commitSuffix.length,
  );
  const bodyBuf = Buffer.from(bodyText, 'utf8');
  if (!bodyBuf.equals(sourceMigrationsRaw)) {
    throw new Error(
      '0006_wb30_base.sql DDL body drifted from packages/plane1-cockpit-runtime/src/wb30/migrations.sql (Buffer.equals mismatch)',
    );
  }

  const uncommented = stripSqlComments(text);
  if (/\bDROP\s+(?:TABLE|INDEX|TRIGGER|SCHEMA|FUNCTION|VIEW)\b/i.test(uncommented)) {
    throw new Error('0006_wb30_base.sql contains forbidden DROP statement');
  }
  if (/\bALTER\s+TABLE\b/i.test(uncommented)) {
    throw new Error('0006_wb30_base.sql contains forbidden ALTER TABLE statement');
  }
  if (/\bTRUNCATE\s+TABLE\b/i.test(uncommented)) {
    throw new Error('0006_wb30_base.sql contains forbidden TRUNCATE TABLE statement');
  }
  if (/\bDELETE\s+FROM\b/i.test(uncommented)) {
    throw new Error('0006_wb30_base.sql contains forbidden DELETE FROM statement');
  }

  const nonIdempotentTables = uncommented.match(
    /\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/gi,
  );
  if (nonIdempotentTables) {
    throw new Error('Found CREATE TABLE without IF NOT EXISTS');
  }
  const nonIdempotentIndexes = uncommented.match(
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/gi,
  );
  if (nonIdempotentIndexes) {
    throw new Error('Found CREATE INDEX without IF NOT EXISTS');
  }

  const tables = extractCreatedTables(text);
  if (tables.length !== 33 || new Set(tables).size !== 33) {
    throw new Error(`Expected exactly 33 unique WB30 tables, found ${tables.length}`);
  }

  return { tableCount: tables.length };
}

describe('Gate 1 · db/migrations/0006_wb30_base.sql Byte-Exact DDL & Idempotency Contract', () => {
  const migration0006Buf = fs.readFileSync(
    path.join(ROOT_DIR, 'db/migrations/0006_wb30_base.sql'),
  );
  const sourceMigrationsBuf = fs.readFileSync(
    path.join(
      ROOT_DIR,
      'packages/plane1-cockpit-runtime/src/wb30/migrations.sql',
    ),
  );

  it('matches packages/plane1-cockpit-runtime/src/wb30/migrations.sql byte-for-byte (Buffer.equals) with all 33 WB30 tables and zero destructive DDL', () => {
    const res = verifyMigration0006Content(
      migration0006Buf,
      sourceMigrationsBuf,
    );
    expect(res.tableCount).toBe(33);
  });

  it('P1-07 mutation guards: rejects subtle index uniqueness, CHECK constraint, and column type drift', () => {
    const raw = migration0006Buf.toString('utf8');

    const mutations: Array<[string, string, string]> = [
      ['CREATE UNIQUE INDEX -> CREATE INDEX', 'CREATE UNIQUE INDEX', 'CREATE INDEX'],
      ['CHECK (seq > 0) -> CHECK (seq >= 0)', 'CHECK (seq > 0)', 'CHECK (seq >= 0)'],
      ['event_id TEXT -> event_id UUID', 'event_id TEXT', 'event_id UUID'],
    ];

    for (const [label, target, replacement] of mutations) {
      expect(raw, `Precondition: target missing for ${label}`).toContain(target);
      const mutated = raw.replace(target, replacement);
      expect(mutated).not.toBe(raw);
      expect(
        () =>
          verifyMigration0006Content(
            Buffer.from(mutated, 'utf8'),
            sourceMigrationsBuf,
          ),
        `Expected guard to reject mutation: ${label}`,
      ).toThrow(/Buffer\.equals mismatch/);
    }
  });
});
