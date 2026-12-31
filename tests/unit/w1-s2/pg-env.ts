import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PgTestEnv {
  DATABASE_URL_TEST: string;
  CONTROL_DATABASE_URL_TEST: string;
}

function parseDotEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(filePath)) {
    return out;
  }
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Loads live PostgreSQL 18 test credentials from process.env or
 * ~/.config/opcorbit-harness/pg-dev.env (Role J local bootstrap location).
 */
export function loadPgTestEnv(): PgTestEnv {
  if (process.env.OPCORBIT_TIME_TRAVEL_NO_PG === '1') {
    throw new Error(
      'Live PostgreSQL disabled under OPCORBIT_TIME_TRAVEL_NO_PG=1',
    );
  }

  const fileEnv = parseDotEnvFile(
    path.join(os.homedir(), '.config', 'opcorbit-harness', 'pg-dev.env'),
  );
  const databaseUrlTest =
    process.env.DATABASE_URL_TEST ?? fileEnv.DATABASE_URL_TEST;
  const controlDatabaseUrlTest =
    process.env.CONTROL_DATABASE_URL_TEST ?? fileEnv.CONTROL_DATABASE_URL_TEST;

  if (!databaseUrlTest || !controlDatabaseUrlTest) {
    throw new Error(
      'Missing DATABASE_URL_TEST or CONTROL_DATABASE_URL_TEST (expected env vars or ~/.config/opcorbit-harness/pg-dev.env)',
    );
  }

  return {
    DATABASE_URL_TEST: databaseUrlTest,
    CONTROL_DATABASE_URL_TEST: controlDatabaseUrlTest,
  };
}
