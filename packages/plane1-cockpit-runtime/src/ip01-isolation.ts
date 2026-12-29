/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { IP01_AUDIT_FILE, Ip01HostAudit, type Ip01AuditPlan } from './ip01-host-audit.ts';

export const IP01_CHANNELS = Object.freeze(['offline-stub'] as const);
export type Ip01Channel = (typeof IP01_CHANNELS)[number];
const deploymentFile = 'ip01-deployment.json';
const activeRoots = new Set<string>();
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const pgIdentity = z.string().regex(/^\d+:[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/);
const nodeIdentity = z.strictObject({
  deploymentId: id,
  nodeId: id,
  hostId: id,
  root: z.string().min(1),
  runtimeUrl: z.string().min(1),
});
const deploymentIdentity = nodeIdentity.extend({ pgIdentity });
const manifest = z.strictObject({
  version: z.literal(1),
  identity: deploymentIdentity,
  bootGeneration: z.number().int().positive(),
});

export type Ip01DeploymentIdentity = Readonly<z.infer<typeof deploymentIdentity>>;
type Ip01NodeIdentity = Readonly<z.infer<typeof nodeIdentity>>;
type Manifest = z.infer<typeof manifest>;

export interface Ip01Config {
  readonly identity: Ip01DeploymentIdentity;
  readonly pgUrl: string;
  readonly port: number;
}

export interface Ip01PgEvidence {
  readonly pgIdentity: string;
  readonly nodes: readonly Ip01NodeIdentity[];
}

export interface Ip01PgLease {
  readonly evidence: Ip01PgEvidence;
  onLost?(callback: () => void): void;
  release(): Promise<void>;
}

export type Ip01PgVerifier = (config: Ip01Config) => Promise<Ip01PgLease>;

type ReadonlyReason =
  | 'deployment_identity_mismatch'
  | 'deployment_state_unverified'
  | 'second_host'
  | 'wrong_pg_identity'
  | 'node_identity_unverified'
  | 'pg_unavailable'
  | 'audit_integrity_unverified'
  | 'host_stopped';

export interface Ip01HostStatus {
  readonly state: 'ready' | 'readonly_pending_verification';
  readonly reason: ReadonlyReason | null;
  readonly bootGeneration: number;
  readonly channels: typeof IP01_CHANNELS;
}

export function isIp01HostRequested(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some((key) => key.startsWith('IP01_'));
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`IP01 requires ${name}`);
  return value;
}

function resolvePersistentRoot(input: string): string {
  if (!path.isAbsolute(input)) throw new Error('IP01_ROOT must be an absolute persistent path');
  let root: string;
  try {
    root = fs.realpathSync(input);
    if (!fs.statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error('IP01_ROOT must be an existing persistent directory');
  }
  const temporaryRoots = [os.tmpdir(), '/tmp', '/var/tmp', '/run', '/dev/shm'].flatMap((candidate) => {
    try {
      return [fs.realpathSync(candidate)];
    } catch {
      return [];
    }
  });
  if (root === path.parse(root).root || temporaryRoots.some((temporary) =>
    root === temporary || root.startsWith(temporary + path.sep))) {
    throw new Error('IP01_ROOT cannot be a system root or temporary directory');
  }
  return root;
}

function loopbackPgUrl(input: string): string {
  try {
    const url = new URL(input);
    if ((url.protocol === 'postgres:' || url.protocol === 'postgresql:') &&
      url.hostname === '127.0.0.1' && url.pathname.length > 1 && !url.search && !url.hash) {
      return url.href;
    }
  } catch {
    // Report the configuration field without disclosing credentials.
  }
  throw new Error('IP01_PG_URL must be an explicit loopback PostgreSQL URL without URL options');
}

export function readIp01Config(env: NodeJS.ProcessEnv, hostId = os.hostname()): Ip01Config {
  if (env.IP01_CHANNELS !== undefined && env.IP01_CHANNELS !== 'offline-stub') {
    throw new Error('IP01_CHANNELS only allows offline-stub');
  }

  const root = resolvePersistentRoot(required(env, 'IP01_ROOT'));
  const rawPort = required(env, 'PLANE1_PORT');
  const port = Number(rawPort);
  if (!/^[1-9]\d{0,4}$/.test(rawPort) || port > 65_535) {
    throw new Error('IP01 requires a fixed PLANE1_PORT between 1 and 65535');
  }
  const runtimeUrl = required(env, 'PLANE1_RUNTIME_URL');
  const url = new URL(`http://127.0.0.1:${port}`);
  if (runtimeUrl !== url.origin && runtimeUrl !== url.href) {
    throw new Error('IP01 requires PLANE1_RUNTIME_URL to be the loopback origin for PLANE1_PORT');
  }

  const identity = deploymentIdentity.parse({
    root,
    pgIdentity: required(env, 'IP01_PG'),
    nodeId: required(env, 'IP01_NODE'),
    deploymentId: required(env, 'IP01_DEPLOYMENT_ID'),
    hostId,
    runtimeUrl: url.origin,
  });
  return Object.freeze({ identity: Object.freeze(identity), port, pgUrl: loopbackPgUrl(required(env, 'IP01_PG_URL')) });
}

class SecondHostError extends Error {}

export async function verifyPostgresIp01Deployment(config: Ip01Config): Promise<Ip01PgLease> {
  const { Client } = await import('pg');
  const client = new Client({
    connectionString: config.pgUrl,
    application_name: 'opcorbit-ip01-host',
    connectionTimeoutMillis: 3_000,
    statement_timeout: 3_000,
    query_timeout: 4_000,
  });
  let lost = false;
  let releasing = false;
  let onLost: (() => void) | undefined;
  const notifyLoss = () => {
    if (releasing || lost) return;
    lost = true;
    onLost?.();
  };
  client.on('error', notifyLoss);
  client.on('end', notifyLoss);
  const release = async () => {
    releasing = true;
    await client.end();
  };
  try {
    await client.connect();
    const result = await client.query<{ pgIdentity: string }>(
      `SELECT system_identifier::text || ':' || current_database() AS "pgIdentity" FROM pg_catalog.pg_control_system()`,
    );
    const pgIdentity = result.rows[0]?.pgIdentity ?? '';
    let nodes: readonly Ip01NodeIdentity[] = [];
    if (pgIdentity === config.identity.pgIdentity) {
      // Held on this connection until clean exit or disconnection.
      const lock = await client.query<{ acquired: boolean }>(
        "SELECT pg_catalog.pg_try_advisory_lock(738309013, 1) AS acquired",
      );
      if (!lock.rows[0]?.acquired) throw new SecondHostError();
      const roster = await client.query<Ip01NodeIdentity>(
        `SELECT deployment_id AS "deploymentId", node_id AS "nodeId", host_id AS "hostId",
                root_path AS "root", runtime_url AS "runtimeUrl"
           FROM public.ip01_deployment_nodes LIMIT 2`,
      );
      nodes = roster.rows;
    }
    return {
      evidence: { pgIdentity, nodes },
      onLost(callback) {
        onLost = callback;
        if (lost) callback();
      },
      release,
    };
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
}

function sameNode(actual: Ip01NodeIdentity | undefined, expected: Ip01NodeIdentity): boolean {
  return actual?.deploymentId === expected.deploymentId
    && actual.nodeId === expected.nodeId
    && actual.hostId === expected.hostId
    && actual.root === expected.root
    && actual.runtimeUrl === expected.runtimeUrl;
}

function readManifest(file: string): Manifest | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Invalid IP01 deployment file');
    return manifest.parse(JSON.parse(fs.readFileSync(fd, 'utf8')));
  } finally {
    fs.closeSync(fd);
  }
}

function syncRoot(root: string): void {
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeManifest(file: string, value: Manifest, firstBoot: boolean): void {
  const staging = `${file}.${randomUUID()}`;
  try {
    fs.writeFileSync(staging, JSON.stringify(manifest.parse(value)) + '\n', {
      flag: 'wx', mode: 0o600, flush: true,
    });
    if (firstBoot) {
      // Distinct databases can hold distinct PG leases. Claim an empty root
      // without overwriting a deployment another database just established.
      fs.linkSync(staging, file);
      fs.unlinkSync(staging);
    } else {
      fs.renameSync(staging, file);
    }
    syncRoot(path.dirname(file));
  } finally {
    fs.rmSync(staging, { force: true });
  }
}

function sameDeployment(previous: Manifest, identity: Ip01DeploymentIdentity): boolean {
  return sameNode(previous.identity, identity) && previous.identity.pgIdentity === identity.pgIdentity;
}

export async function prepareIp01Host(config: Ip01Config, verify: Ip01PgVerifier = verifyPostgresIp01Deployment) {
  const { identity } = config;
  const file = path.join(identity.root, deploymentFile);
  const attemptId = `boot-${randomUUID()}`;
  let ownsRoot = false;
  let postgres: Ip01PgLease | undefined;
  let manifestOnDisk: Manifest | null = null;
  let bootGeneration = 0;
  let reason: ReadonlyReason | null = null;
  let stopped = false;
  let constructed = false;

  const release = async () => {
    try {
      await postgres?.release();
    } finally {
      postgres = undefined;
      if (ownsRoot) activeRoots.delete(identity.root);
      ownsRoot = false;
    }
  };

  try {
    if (activeRoots.has(identity.root)) {
      reason = 'second_host';
    } else {
      activeRoots.add(identity.root);
      ownsRoot = true;
    }

    try {
      manifestOnDisk = readManifest(file);
      bootGeneration = manifestOnDisk?.bootGeneration ?? 0;
    } catch {
      reason ??= 'deployment_state_unverified';
    }
    const auditPath = path.join(identity.root, IP01_AUDIT_FILE);
    const hadAudit = fs.existsSync(auditPath);
    const audit = new Ip01HostAudit(identity.root, manifestOnDisk !== null);
    if (!manifestOnDisk && hadAudit && reason === null) {
      // Before an identity is registered the file can only contain read-only boots.
      // This detects deletion of the deployment marker after a successful boot.
      try {
        if (audit.records().some((record) => record.bootGeneration > 0)) reason = 'deployment_state_unverified';
      } catch {
        reason = 'audit_integrity_unverified';
      }
    }
    if (manifestOnDisk && !sameDeployment(manifestOnDisk, identity)) {
      reason ??= 'deployment_identity_mismatch';
    }

    if (reason === null) {
      try {
        postgres = await verify(config);
        postgres.onLost?.(() => { reason ??= 'pg_unavailable'; });
        const { evidence } = postgres;
        if (evidence.pgIdentity !== identity.pgIdentity) reason = 'wrong_pg_identity';
        else if (evidence.nodes.length !== 1 || !sameNode(evidence.nodes[0], identity)) reason = 'node_identity_unverified';
      } catch (error) {
        reason = error instanceof SecondHostError ? 'second_host' : 'pg_unavailable';
      }
    }

    if (reason === null) {
      // Re-read under the database lease. A previous process may have
      // completed a boot while this process was acquiring its connection.
      try {
        const current = readManifest(file);
        if (manifestOnDisk && (!current || current.bootGeneration < manifestOnDisk.bootGeneration)) {
          reason = 'deployment_state_unverified';
        }
        manifestOnDisk = current;
        bootGeneration = current?.bootGeneration ?? 0;
        if (current && !sameDeployment(current, identity)) reason = 'deployment_identity_mismatch';
      } catch {
        reason = 'deployment_state_unverified';
      }
    }
    if (reason === null && !audit.recover(bootGeneration)) reason = 'audit_integrity_unverified';
    if (reason === null) {
      try {
        writeManifest(file, { version: 1, identity, bootGeneration: bootGeneration + 1 }, manifestOnDisk === null);
        bootGeneration++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        reason = 'deployment_identity_mismatch';
      }
    }
    audit.recordStart(bootGeneration, attemptId, reason === null ? 'ready' : 'readonly_pending_verification', reason);
    if (reason !== null) await release();

    const status = (): Ip01HostStatus => {
      const currentReason = stopped ? 'host_stopped' : reason ?? (audit.frozen ? 'audit_integrity_unverified' : null);
      return Object.freeze({
        state: currentReason === null ? 'ready' : 'readonly_pending_verification',
        reason: currentReason,
        bootGeneration,
        channels: IP01_CHANNELS,
      });
    };
    const assertCanStart = () => {
      const { reason } = status();
      if (reason !== null) throw new Error(`IP01 readonly_pending_verification: ${reason}`);
    };
    const assertChannel = (channel: unknown): Ip01Channel => {
      assertCanStart();
      if (channel !== IP01_CHANNELS[0]) throw new Error('IP01 requires explicit offline-stub channel');
      return channel;
    };

    return Object.freeze({
      status,
      audit: Object.freeze({
        inspect: () => audit.inspect(),
        records: () => audit.records(),
        report: (id: string) => audit.report(id),
      }),
      assertCanStart,
      assertChannel,
      beginGroup: (plan: Ip01AuditPlan) => audit.beginGroup(bootGeneration, plan, assertCanStart),
      construct<T>(factory: (context: { readonly channels: typeof IP01_CHANNELS }) => T): T | undefined {
        if (status().state !== 'ready') return undefined;
        if (constructed) throw new Error('IP01 runtime already constructed');
        constructed = true;
        return factory(Object.freeze({ channels: IP01_CHANNELS }));
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        try {
          audit.recordStop(bootGeneration, attemptId);
        } finally {
          await release();
        }
      },
    });
  } catch (error) {
    await release();
    throw error;
  }
}
