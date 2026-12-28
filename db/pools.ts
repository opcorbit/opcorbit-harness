import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema/index';

export interface AppPoolEnv {
  DATABASE_URL?: string;
  [key: string]: string | undefined;
}

export interface ControlPoolEnv {
  CONTROL_DATABASE_URL?: string;
  OPCORBIT_CTRL_LOCK_TIMEOUT_MS?: string;
  OPCORBIT_CTRL_STATEMENT_TIMEOUT_MS?: string;
  [key: string]: string | undefined;
}

function requireEnvUrl(value: string | undefined, envName: string): string {
  if (!value || value.trim().length === 0) {
    throw new Error(
      `Missing required PostgreSQL connection env var: ${envName}`,
    );
  }
  return value.trim();
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  maxAllowed: number,
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(parsed, maxAllowed);
}

/**
 * Primary business PostgreSQL pool (role: opcorbit_app, scram-sha-256).
 * Strictly separated from out-of-event-loop control pool.
 */
export function createAppPool(
  env: AppPoolEnv = process.env,
  overrides: Partial<PoolConfig> = {},
): Pool {
  const connectionString = requireEnvUrl(env.DATABASE_URL, 'DATABASE_URL');
  return new Pool({
    connectionString,
    application_name: 'opcorbit_app',
    max: 12,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ...overrides,
  });
}

export const CONTROL_POOL_MAX_LOCK_TIMEOUT_MS = 250 as const;
export const CONTROL_POOL_MAX_STATEMENT_TIMEOUT_MS = 500 as const;

const FORBIDDEN_CONTROL_DSN_PARAMS = new Set([
  'options',
  'lock_timeout',
  'statement_timeout',
]);

export type ControlPoolOverrides = Omit<
  Partial<PoolConfig>,
  'options' | 'connectionString'
>;

function parseControlDatabaseUrl(rawUrl: string): Pick<
  PoolConfig,
  'host' | 'port' | 'database' | 'user' | 'password' | 'ssl'
> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      'Invalid CONTROL_DATABASE_URL: must be a valid postgresql:// URL',
    );
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(
      `Invalid CONTROL_DATABASE_URL protocol: ${parsed.protocol} (expected postgresql://)`,
    );
  }

  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_CONTROL_DSN_PARAMS.has(key.toLowerCase())) {
      throw new Error(
        `createControlPool forbids query parameter "${key}" in CONTROL_DATABASE_URL; lock_timeout and statement_timeout are hard-enforced`,
      );
    }
  }

  const host = decodeURIComponent(parsed.hostname || '127.0.0.1');
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in CONTROL_DATABASE_URL: ${parsed.port}`);
  }

  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  const user = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password
    ? decodeURIComponent(parsed.password)
    : undefined;

  const sslmode = parsed.searchParams.get('sslmode')?.toLowerCase();
  const ssl =
    sslmode && sslmode !== 'disable'
      ? { rejectUnauthorized: sslmode === 'verify-full' || sslmode === 'verify-ca' }
      : undefined;

  return {
    host,
    port,
    ...(database ? { database } : {}),
    ...(user ? { user } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(ssl !== undefined ? { ssl } : {}),
  };
}

/**
 * Dedicated short-transaction revocation control-plane pool (role: opcorbit_ctrl).
 * Per RC8 Patch-1 / C01 / M0-SPEC: runs in isolated control worker/process with
 * hard-capped lock_timeout (<= 250ms) and statement_timeout (<= 500ms) so long
 * app queries can NEVER stall T0 -> T1.
 *
 * Fail-closed against BOTH overrides.options AND DSN query parameters
 * (?options=, ?lock_timeout=, ?statement_timeout=): parses the URL into discrete
 * pg.Pool fields so pg@8.x can never re-parse a DSN `options` query string.
 */
export function createControlPool(
  env: ControlPoolEnv = process.env,
  overrides: ControlPoolOverrides = {},
): Pool {
  if (
    'options' in overrides &&
    (overrides as Partial<PoolConfig>).options !== undefined
  ) {
    throw new Error(
      'createControlPool forbids overriding PostgreSQL options; lock_timeout and statement_timeout are hard-enforced',
    );
  }
  if (
    'connectionString' in overrides &&
    (overrides as Partial<PoolConfig>).connectionString !== undefined
  ) {
    throw new Error(
      'createControlPool forbids overriding connectionString; configure CONTROL_DATABASE_URL instead',
    );
  }

  const rawUrl = requireEnvUrl(
    env.CONTROL_DATABASE_URL,
    'CONTROL_DATABASE_URL',
  );
  const discreteConn = parseControlDatabaseUrl(rawUrl);

  const lockTimeoutMs = parsePositiveInt(
    env.OPCORBIT_CTRL_LOCK_TIMEOUT_MS,
    CONTROL_POOL_MAX_LOCK_TIMEOUT_MS,
    CONTROL_POOL_MAX_LOCK_TIMEOUT_MS,
  );
  const statementTimeoutMs = parsePositiveInt(
    env.OPCORBIT_CTRL_STATEMENT_TIMEOUT_MS,
    CONTROL_POOL_MAX_STATEMENT_TIMEOUT_MS,
    CONTROL_POOL_MAX_STATEMENT_TIMEOUT_MS,
  );

  return new Pool({
    ...overrides,
    ...discreteConn,
    application_name: 'opcorbit_ctrl',
    max: overrides.max ?? 4,
    idleTimeoutMillis: overrides.idleTimeoutMillis ?? 15_000,
    connectionTimeoutMillis: overrides.connectionTimeoutMillis ?? 1_000,
    options: `-c lock_timeout=${lockTimeoutMs}ms -c statement_timeout=${statementTimeoutMs}ms`,
  });
}

export function createAppDb(pool: Pool) {
  return drizzle(pool, { schema });
}

export function createControlDb(pool: Pool) {
  return drizzle(pool, { schema });
}
