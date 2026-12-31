/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Isolated loopback PostgreSQL 18 cluster & database provisioner for
 * OOH-WB1230-BE Wave C-1 (29-sample acceptance cluster on 54342 and
 * independent Phase-2 live preview on 54341).
 *
 * Hard safety guard: strictly refuses protected PG ports 5432, 54330, 54339.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { assertPortNotProtected } from './catalog.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '../../..');

const STAGE01_MIGRATIONS_DIR = path.join(REPO_ROOT, 'db', 'migrations');
const WB30_MIGRATIONS_SQL = path.join(
  REPO_ROOT,
  'packages',
  'plane1-cockpit-runtime',
  'src',
  'wb30',
  'migrations.sql',
);

const PG_SUPERUSER = 'opcorbit_wb30';

export interface PgClusterConfig {
  readonly port: number;
  readonly pgDataDir: string;
  readonly logFile: string;
}

export interface SeededPgInstanceInfo {
  readonly pgUrl: string;
  readonly pgIdentity: string;
  readonly dbName: string;
}

function resolvePgBin(name: 'initdb' | 'pg_ctl' | 'psql' | 'pg_isready'): string {
  const candidates = [
    `/opt/homebrew/opt/postgresql@18/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
    `/usr/local/opt/postgresql@18/bin/${name}`,
    `/usr/local/bin/${name}`,
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return name;
}

export function isPgClusterRunning(pgDataDir: string): boolean {
  if (!fs.existsSync(path.join(pgDataDir, 'PG_VERSION'))) {
    return false;
  }
  try {
    execFileSync(resolvePgBin('pg_ctl'), ['-D', pgDataDir, 'status'], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

export function readPgClusterPid(pgDataDir: string): number | null {
  const pidPath = path.join(pgDataDir, 'postmaster.pid');
  if (!fs.existsSync(pidPath)) {
    return null;
  }
  const firstLine = fs.readFileSync(pidPath, 'utf8').split(/\r?\n/)[0]?.trim() ?? '';
  const parsed = Number(firstLine);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function ensurePg18ClusterStarted(config: PgClusterConfig): {
  readonly pid: number | null;
  readonly adminUrl: string;
} {
  assertPortNotProtected(config.port, 'pg');
  fs.mkdirSync(path.dirname(config.logFile), { recursive: true });
  const pgDataDir = path.resolve(config.pgDataDir);

  if (!fs.existsSync(path.join(pgDataDir, 'PG_VERSION'))) {
    fs.mkdirSync(pgDataDir, { recursive: true });
    execFileSync(
      resolvePgBin('initdb'),
      [
        '-D',
        pgDataDir,
        '-U',
        PG_SUPERUSER,
        '--auth=trust',
        '--encoding=UTF8',
        '--locale=C',
      ],
      { stdio: 'pipe' },
    );
    const pgConf = path.join(pgDataDir, 'postgresql.conf');
    fs.appendFileSync(
      pgConf,
      [
        '',
        '# OOH-WB1230-BE isolated loopback configuration',
        "listen_addresses = '127.0.0.1'",
        `port = ${config.port}`,
        'max_connections = 120',
        'shared_buffers = 64MB',
        'fsync = off',
        'synchronous_commit = off',
        'full_page_writes = off',
        `unix_socket_directories = '${pgDataDir.replaceAll("'", "''")}'`,
        '',
      ].join('\n'),
      'utf8',
    );
  }

  if (!isPgClusterRunning(pgDataDir)) {
    execFileSync(
      resolvePgBin('pg_ctl'),
      [
        '-D',
        pgDataDir,
        '-l',
        config.logFile,
        '-o',
        `-p ${config.port} -h 127.0.0.1 -k ${pgDataDir}`,
        '-w',
        'start',
      ],
      { stdio: 'pipe' },
    );
  }

  return {
    pid: readPgClusterPid(pgDataDir),
    adminUrl: `postgresql://${PG_SUPERUSER}@127.0.0.1:${config.port}/postgres`,
  };
}

export function stopPg18Cluster(pgDataDir: string, port: number): boolean {
  assertPortNotProtected(port, 'pg');
  if (!isPgClusterRunning(pgDataDir)) {
    return false;
  }
  try {
    execFileSync(resolvePgBin('pg_ctl'), ['-D', pgDataDir, '-m', 'fast', '-w', 'stop'], {
      stdio: 'pipe',
    });
    return true;
  } catch {
    try {
      execFileSync(resolvePgBin('pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', '-w', 'stop'], {
        stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  }
}

export function buildDbUrl(port: number, dbName: string): string {
  assertPortNotProtected(port, 'pg');
  return `postgresql://${PG_SUPERUSER}@127.0.0.1:${port}/${dbName}`;
}

export async function applyAllMigrationsToDatabase(pgUrl: string): Promise<{
  readonly stage01Files: readonly string[];
  readonly wb30TableCount: number;
  readonly pgIdentity: string;
}> {
  const pool = new Pool({ connectionString: pgUrl });
  try {
    const verRes = await pool.query<{ num: string }>(
      "SELECT current_setting('server_version_num') AS num",
    );
    const verNum = Number(verRes.rows[0]?.num ?? '0');
    if (verNum < 180000 || verNum >= 190000) {
      throw new Error(`Expected PostgreSQL 18, got server_version_num=${verNum}`);
    }

    const stage01Files = fs
      .readdirSync(STAGE01_MIGRATIONS_DIR)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    for (const file of stage01Files) {
      const sqlText = fs.readFileSync(path.join(STAGE01_MIGRATIONS_DIR, file), 'utf8');
      await pool.query(sqlText);
    }

    const wb30Sql = fs.readFileSync(WB30_MIGRATIONS_SQL, 'utf8');
    await pool.query(wb30Sql);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.ip01_deployment_nodes (
        deployment_id text NOT NULL,
        node_id text NOT NULL,
        host_id text NOT NULL,
        root_path text NOT NULL,
        runtime_url text NOT NULL
      )
    `);

    const countRes = await pool.query<{ cnt: string }>(`
      SELECT count(*)::text AS cnt
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name LIKE 'wb30_%'
    `);
    const idRes = await pool.query<{ identity: string }>(
      "SELECT system_identifier::text || ':' || current_database() AS identity FROM pg_catalog.pg_control_system()",
    );
    const pgIdentity = idRes.rows[0]?.identity;
    if (!pgIdentity) {
      throw new Error('Failed to read pg_control_system() identity');
    }
    return {
      stage01Files,
      wb30TableCount: Number(countRes.rows[0]?.cnt ?? '0'),
      pgIdentity,
    };
  } finally {
    await pool.end();
  }
}

export async function ensureTemplateDatabase(
  port: number,
  templateDbName = 'wb30_c1_template',
): Promise<void> {
  assertPortNotProtected(port, 'pg');
  const admin = new Pool({ connectionString: buildDbUrl(port, 'postgres') });
  let needsCreate = true;
  try {
    const exists = await admin.query<{ exists: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS exists',
      [templateDbName],
    );
    if (exists.rows[0]?.exists) {
      const probe = new Pool({ connectionString: buildDbUrl(port, templateDbName) });
      try {
        const ready = await probe.query<{ ready: boolean }>(`
          SELECT (
            to_regclass('public.tenants') IS NOT NULL
            AND to_regclass('public.wb30_operations') IS NOT NULL
            AND to_regclass('public.ip01_deployment_nodes') IS NOT NULL
          ) AS ready
        `);
        if (ready.rows[0]?.ready) {
          needsCreate = false;
        }
      } finally {
        await probe.end();
      }
      if (needsCreate) {
        await admin.query(`DROP DATABASE IF EXISTS "${templateDbName}" WITH (FORCE)`);
      }
    }
    if (needsCreate) {
      await admin.query(`CREATE DATABASE "${templateDbName}"`);
    }
  } finally {
    await admin.end();
  }

  if (needsCreate) {
    await applyAllMigrationsToDatabase(buildDbUrl(port, templateDbName));
  }
}

export async function recreateDatabaseFromTemplate(
  port: number,
  dbName: string,
  templateDbName = 'wb30_c1_template',
): Promise<string> {
  assertPortNotProtected(port, 'pg');
  if (!/^[a-z0-9_]+$/.test(dbName)) {
    throw new Error(`Invalid database name "${dbName}"`);
  }
  const admin = new Pool({ connectionString: buildDbUrl(port, 'postgres') });
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${dbName}" TEMPLATE "${templateDbName}"`);
  } finally {
    await admin.end();
  }
  return buildDbUrl(port, dbName);
}

export interface SeedIp01PgRecordsInput {
  readonly pgUrl: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly extraActorIds?: readonly string[];
  readonly allowedProjectIds: readonly string[];
  readonly deploymentId: string;
  readonly nodeId: string;
  readonly rootPath: string;
  readonly runtimeUrl: string;
  readonly conversations?: readonly Readonly<{
    readonly conversationId: string;
    readonly projectId: string;
    readonly botId: string;
    readonly title: string;
    readonly updatedAt: string;
    readonly messages: readonly Readonly<{
      readonly messageId: string;
      readonly role: 'user' | 'assistant';
      readonly content: string;
      readonly createdAt: string;
    }>[];
  }>[];
}

export async function seedIp01PgRecords(input: SeedIp01PgRecordsInput): Promise<string> {
  const pool = new Pool({ connectionString: input.pgUrl });
  try {
    await pool.query(
      'INSERT INTO tenants (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [input.tenantId, input.tenantId],
    );

    const actors = [input.ownerActorId, ...(input.extraActorIds ?? [])];
    for (const actorId of actors) {
      await pool.query(
        `INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids)
         VALUES ($1, $2, $3, 'sme_owner', $4::jsonb)
         ON CONFLICT (id) DO UPDATE SET allowed_project_ids = EXCLUDED.allowed_project_ids, active = true`,
        [actorId, input.tenantId, actorId, JSON.stringify(input.allowedProjectIds)],
      );
    }

    await pool.query('DELETE FROM public.ip01_deployment_nodes');
    await pool.query(
      `INSERT INTO public.ip01_deployment_nodes (deployment_id, node_id, host_id, root_path, runtime_url)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.deploymentId, input.nodeId, os.hostname(), input.rootPath, input.runtimeUrl],
    );

    for (const conv of input.conversations ?? []) {
      await pool.query(
        `INSERT INTO conversations (
           id, tenant_id, project_id, actor_id, bot_id, title,
           execution_mode, selected_model_id, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'byos_internal_self_use', 'offline-stub-default', $7::timestamptz, $7::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        [
          conv.conversationId,
          input.tenantId,
          conv.projectId,
          input.ownerActorId,
          conv.botId,
          conv.title,
          conv.updatedAt,
        ],
      );
      let turnIndex = 0;
      for (const msg of conv.messages) {
        turnIndex += 1;
        const sha = createHash('sha256').update(msg.content).digest('hex');
        await pool.query(
          `INSERT INTO conversation_messages (
             id, tenant_id, project_id, thread_id, author_user_id, role,
             turn_index, execution_mode, content_text, content_sha256,
             policy_epoch, control_epoch, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'byos_internal_self_use', $8, $9, 1, 1, $10::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            msg.messageId,
            input.tenantId,
            conv.projectId,
            conv.conversationId,
            input.ownerActorId,
            msg.role,
            turnIndex,
            msg.content,
            sha,
            msg.createdAt,
          ],
        );
      }
    }

    const idRes = await pool.query<{ identity: string }>(
      "SELECT system_identifier::text || ':' || current_database() AS identity FROM pg_catalog.pg_control_system()",
    );
    const pgIdentity = idRes.rows[0]?.identity;
    if (!pgIdentity) {
      throw new Error('Failed to read pg_control_system() identity after seeding');
    }
    return pgIdentity;
  } finally {
    await pool.end();
  }
}
