/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Gate 1 Verification for `db/migrations/0006_wb30_base.sql`.
 * Ensures complete 33-table parity with `packages/plane1-cockpit-runtime/src/wb30/migrations.sql`,
 * strict additive idempotency (`IF NOT EXISTS`), and zero destructive DDL.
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

function extractCreatedIndexes(sql: string): string[] {
  const matches = [
    ...stripSqlComments(sql).matchAll(
      /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi,
    ),
  ];
  return matches.map((m) => m[1]!.toLowerCase()).sort();
}

describe('Gate 1 · db/migrations/0006_wb30_base.sql Additive & Idempotency Contract', () => {
  const migration0006 = fs.readFileSync(
    path.join(ROOT_DIR, 'db/migrations/0006_wb30_base.sql'),
    'utf8',
  );
  const sourceMigrations = fs.readFileSync(
    path.join(
      ROOT_DIR,
      'packages/plane1-cockpit-runtime/src/wb30/migrations.sql',
    ),
    'utf8',
  );

  it('covers all 33 WB30 base tables and all indexes identically to W/migrations.sql', () => {
    const tables0006 = extractCreatedTables(migration0006);
    const tablesSource = extractCreatedTables(sourceMigrations);

    expect(tablesSource).toHaveLength(33);
    expect(tables0006).toHaveLength(33);
    expect(new Set(tables0006).size).toBe(33);
    expect(tables0006).toEqual(tablesSource);

    const indexes0006 = extractCreatedIndexes(migration0006);
    const indexesSource = extractCreatedIndexes(sourceMigrations);
    expect(indexes0006.length).toBeGreaterThanOrEqual(50);
    expect(indexes0006).toEqual(indexesSource);
  });

  it('is strictly additive and idempotent (zero DROP/ALTER/TRUNCATE/DELETE, all CREATE use IF NOT EXISTS)', () => {
    const uncommented = stripSqlComments(migration0006);

    expect(uncommented).toContain('BEGIN;');
    expect(uncommented).toContain('COMMIT;');

    // Zero destructive or legacy-mutating DDL
    expect(uncommented).not.toMatch(/\bDROP\s+(?:TABLE|INDEX|TRIGGER|SCHEMA|FUNCTION|VIEW)\b/i);
    expect(uncommented).not.toMatch(/\bALTER\s+TABLE\b/i);
    expect(uncommented).not.toMatch(/\bTRUNCATE\s+TABLE\b/i);
    expect(uncommented).not.toMatch(/\bDELETE\s+FROM\b/i);

    // Every CREATE TABLE and CREATE [UNIQUE] INDEX must specify IF NOT EXISTS
    const nonIdempotentTables = uncommented.match(
      /\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/gi,
    );
    const nonIdempotentIndexes = uncommented.match(
      /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/gi,
    );
    expect(nonIdempotentTables).toBeNull();
    expect(nonIdempotentIndexes).toBeNull();
  });
});
