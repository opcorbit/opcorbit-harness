import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';

const W1_S1_SUITE_ADVISORY_LOCK_KEY = 815101;

function parseEnvFile(filePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return result;

  const raw = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Resolves `DATABASE_URL_TEST` from process.env or `~/.config/opcorbit-harness/pg-dev.env`
 * without logging or exporting credentials.
 */
export function resolveTestDatabaseUrl(): string | null {
  if (process.env.OPCORBIT_TIME_TRAVEL_NO_PG === '1') {
    return null;
  }

  const fromEnv = process.env.DATABASE_URL_TEST?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }

  const pgDevEnvPath = path.join(
    os.homedir(),
    '.config',
    'opcorbit-harness',
    'pg-dev.env',
  );
  const parsed = parseEnvFile(pgDevEnvPath);
  const fromFile = parsed.DATABASE_URL_TEST?.trim();
  if (fromFile && fromFile.length > 0) {
    return fromFile;
  }

  return null;
}

/**
 * Serializes live PG 18 integration test files sharing `opcorbit_harness_test`
 * via a PostgreSQL session advisory lock so parallel Vitest workers never race
 * on seeded synthetic rows.
 */
export async function acquireLiveDbSuiteLock(
  connectionString: string,
): Promise<() => Promise<void>> {
  const client = new Client({ connectionString });
  await client.connect();
  await client.query('SELECT pg_advisory_lock($1)', [
    W1_S1_SUITE_ADVISORY_LOCK_KEY,
  ]);
  return async () => {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [
        W1_S1_SUITE_ADVISORY_LOCK_KEY,
      ]);
    } finally {
      await client.end();
    }
  };
}
