import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  isMainThread,
  parentPort,
  threadId,
  workerData,
  type MessagePort,
} from 'node:worker_threads';
import {
  CONTROL_REVOKE_PATH,
  ControlRevokeRequestSchema,
  ControlRevokeResponseSchema,
  EXECUTOR_IPC_VERSION,
  ExecutorControlFrameSchema,
  type ControlRevokeRequest,
  type ControlRevokeResponse,
  type ExecutorControlFrame,
} from '@contracts/index';
import { createControlPool } from '@db/pools';
import { Pool, type PoolConfig } from 'pg';
import {
  CONTROL_HEALTH_FAULTED,
  CONTROL_HEALTH_OK,
  CONTROL_HEALTH_SHUTTING_DOWN,
  attachControlEpochMemory,
  publishRevocationEpochAtomic,
  raisePartitionEpochAtomic,
  readGlobalEpochSync,
  readHeartbeatMsSync,
  setControlHealthSync,
  writeHeartbeatSync,
  type ControlEpochMemoryView,
} from './epoch-memory';
import { listenOnUnixSocket } from './unix-socket';

export const CONTROL_HEALTH_PATH = '/control/v1/health' as const;
export const CONTROL_SESSION_LOGOUT_PATH = '/control/v1/sessions/logout' as const;
export const CONTROL_AUTH_TOKEN_HEADER = 'x-opcorbit-control-token' as const;
export const CONTROL_VERIFIED_SESSION_HEADER = 'x-opcorbit-verified-session-id' as const;
export const CONTROL_VERIFIED_TENANT_HEADER = 'x-opcorbit-verified-tenant-id' as const;
export const CONTROL_VERIFIED_ACTOR_HEADER = 'x-opcorbit-verified-actor-id' as const;
export const CONTROL_VERIFIED_ROLE_HEADER = 'x-opcorbit-verified-role' as const;
const MAX_BODY_BYTES = 64 * 1024;

function verifyControlAuthToken(
  req: http.IncomingMessage,
  expectedToken: string,
): boolean {
  const rawHeader = req.headers[CONTROL_AUTH_TOKEN_HEADER];
  if (typeof rawHeader !== 'string') {
    return false;
  }
  const provided = rawHeader.trim();
  if (provided.length === 0 || expectedToken.length === 0) {
    return false;
  }
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256')
    .update(expectedToken, 'utf8')
    .digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export interface ControlRevocationSignal {
  frame: ExecutorControlFrame;
  commandId: string;
  tenantId: string;
  opportunityId: string | null;
  partitionKey: string;
  reason: ControlRevokeRequest['reason'];
  t0AcceptedAtNs: string;
  t1EpochPublishedAtNs: string;
}

export interface ControlWorkerInitData {
  __opcorbitControlWorker: true;
  sharedBuffer: SharedArrayBuffer;
  bucketCount: number;
  bindHost?: string;
  bindPort?: number;
  socketPath?: string;
  controlAuthToken: string;
  controlDatabaseUrl?: string;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  controlPort: MessagePort;
}

export type ControlWorkerParentMessage =
  | {
      type: 'ready';
      threadId: number;
      pid: number;
      host: string | null;
      port: number | null;
      socketPath: string | null;
      endpointUrl: string;
      dbMode: 'postgres' | 'memory';
    }
  | {
      type: 'fatal';
      message: string;
      code?: string;
    };

export interface ActivePgCommitRegistration {
  commitId: string;
  tenantId: string;
  opportunityId: string | null;
  sessionId?: string | null;
  writerPid: number;
  cancelPoolConfig: {
    connectionString?: string;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    ssl?: boolean | { rejectUnauthorized: boolean };
  };
}

export type ControlWorkerInboundMessage =
  | { type: 'shutdown' }
  | { type: 'pause_heartbeat' }
  | { type: 'resume_heartbeat' }
  | { type: 'register_active_pg_commit'; commit: ActivePgCommitRegistration }
  | { type: 'unregister_active_pg_commit'; commitId: string };

interface AppendOnlyMemoryEpochEntry {
  seq: number;
  tenantId: string;
  opportunityId: string | null;
  partitionKey: string;
  epochValue: number;
  commandId: string;
  actorId: string;
  reason: string;
  t0AcceptedAtNs: string;
  createdAt: string;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body exceeds 64 KiB control-plane limit'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.length === 0 ? {} : JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });

    req.on('error', reject);
  });
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function isPgErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

function getPgConstraint(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'constraint' in err
    ? String((err as { constraint?: unknown }).constraint ?? '')
    : undefined;
}

class RevocationCommandConflict extends Error {}

function watchControlPort(port: MessagePort) {
  // A replacement may have already emitted close. Only an attached port can
  // hold an event-loop reference. Restore its original state after the probe.
  const hadRef = port.hasRef();
  if (!hadRef) port.ref();
  const state = { port, closed: !port.hasRef() };
  if (!hadRef) port.unref();
  if (!state.closed) port.once('close', () => { state.closed = true; });
  return state;
}

export interface ControlWorkerRuntime {
  server: http.Server;
  host: string | null;
  port: number | null;
  socketPath: string | null;
  endpointUrl: string;
  dbMode: 'postgres' | 'memory';
  pauseHeartbeat: () => void;
  resumeHeartbeat: () => void;
  registerActivePgCommit: (commit: ActivePgCommitRegistration) => void;
  unregisterActivePgCommit: (commitId: string) => void;
  shutdown: () => Promise<void>;
}

/**
 * Starts the dedicated out-of-event-loop revocation control plane runtime:
 * - Own HTTP server on isolated loopback port or Unix domain socket
 * - Own dedicated short-tx PG 18 pool (opcorbit_ctrl, lock_timeout <= 250ms)
 * - Direct Atomics publication into SharedArrayBuffer
 * - Out-of-band control frame broadcast on independent controlPort
 * - Periodic 64-bit heartbeat updates for fail-closed liveness
 */
export async function startControlWorkerRuntime(
  config: Omit<ControlWorkerInitData, '__opcorbitControlWorker'>,
): Promise<ControlWorkerRuntime> {
  const expectedAuthToken = config.controlAuthToken?.trim();
  if (!expectedAuthToken || expectedAuthToken.length === 0) {
    throw new Error(
      'Control plane worker requires a non-empty controlAuthToken (P1-4 fail-closed)',
    );
  }

  const view: ControlEpochMemoryView = attachControlEpochMemory(
    config.sharedBuffer,
    config.bucketCount,
  );

  const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
  let broadcast = watchControlPort(config.controlPort);
  const publishedEpochs = new Map<string, number>();
  const partitionEpochWatermark = new Map<string, number>();
  const memoryEntries: AppendOnlyMemoryEpochEntry[] = [];
  const memoryCommands = new Map<string, AppendOnlyMemoryEpochEntry>();
  // An append-only epoch proves persistence only. A fresh worker has no proof
  // of delivery, so the first retry after restart must run both fences again.
  const completedFences = new Set<string>();
  const partitionCancellation = new Map<string, Promise<void>>();
  const pendingRevocations = new Map<string, {
    partitionKey: string;
    result: Promise<ControlRevokeResponse>;
  }>();
  // P1-1 + P1-2: Track active PG COMMITs and cancel them via dedicated 2-slot cancel pool
  // BEFORE returning HTTP 200 ACK (never competing with 12-slot appPool and strictly checking query ~* '^\\s*COMMIT\\b'!).
  const activePgCommits = new Map<string, ActivePgCommitRegistration>();
  const cancelPools = new Map<string, Pool>();

  const getOrCreateCancelPool = (
    cfg: ActivePgCommitRegistration['cancelPoolConfig'],
  ): Pool => {
    const key = JSON.stringify({
      connectionString: cfg.connectionString ?? null,
      host: cfg.host ?? null,
      port: cfg.port ?? null,
      user: cfg.user ?? null,
      database: cfg.database ?? null,
    });
    const existing = cancelPools.get(key);
    if (existing) return existing;
    const poolCfg: PoolConfig = {
      ...(cfg.connectionString ? { connectionString: cfg.connectionString } : {}),
      ...(cfg.host ? { host: cfg.host } : {}),
      ...(cfg.port !== undefined ? { port: cfg.port } : {}),
      ...(cfg.user ? { user: cfg.user } : {}),
      ...(cfg.password !== undefined ? { password: cfg.password } : {}),
      ...(cfg.database ? { database: cfg.database } : {}),
      ...(cfg.ssl !== undefined ? { ssl: cfg.ssl } : {}),
      application_name: 'opcorbit_ctrl_commit_cancel',
      max: 2,
      idleTimeoutMillis: 15_000,
      allowExitOnIdle: true,
      connectionTimeoutMillis: 1_500,
      statement_timeout: 500,
    };
    const created = new Pool(poolCfg);
    created.on('error', () => {
      // Ignore idle cancel pool connection errors
    });
    cancelPools.set(key, created);
    return created;
  };

  const cancelSingleActiveCommit = async (
    commit: ActivePgCommitRegistration,
  ): Promise<void> => {
    const cancelPool = getOrCreateCancelPool(commit.cancelPoolConfig);
    // Retry briefly (up to 3 attempts, 3ms apart) in case COMMIT is in sub-ms socket transit to PG
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (activePgCommits.get(commit.commitId) !== commit) return;
      try {
        const res = await cancelPool.query<{ cancelled?: boolean }>(
          `SELECT pg_cancel_backend(pid) AS cancelled
           FROM pg_stat_activity
           WHERE pid = $1
             AND state = 'active'
             AND UPPER(BTRIM(query)) ~ '^COMMIT($|[[:space:];])'`,
          [commit.writerPid],
        );
        if ((res.rowCount ?? 0) > 0 && res.rows[0]?.cancelled === true) {
          return;
        }
      } catch {
        // Never expose connection details or classify a cancel-pool timeout
        // as an epoch INSERT timeout (which would bump the epoch again).
        throw new Error('Control plane COMMIT cancellation failed');
      }
      if (attempt < 2 && activePgCommits.has(commit.commitId)) {
        await new Promise((resolve) => setTimeout(resolve, 3));
      }
    }
    if (activePgCommits.get(commit.commitId) === commit) {
      throw new Error('Control plane COMMIT cancellation unconfirmed');
    }
  };

  const cancelMatchingActiveCommits = async (filter: {
    tenantId?: string;
    opportunityId?: string | null;
    sessionId?: string | null;
  }): Promise<void> => {
    if (activePgCommits.size === 0) return;
    const matching: ActivePgCommitRegistration[] = [];
    for (const commit of activePgCommits.values()) {
      const matchesSession =
        Boolean(filter.sessionId) && commit.sessionId === filter.sessionId;
      const matchesPartition =
        Boolean(filter.tenantId) &&
        commit.tenantId === filter.tenantId &&
        (filter.opportunityId === null ||
          filter.opportunityId === undefined ||
          commit.opportunityId === filter.opportunityId);
      if (matchesSession || matchesPartition) {
        matching.push(commit);
      }
    }
    if (matching.length === 0) return;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(matching.map(cancelSingleActiveCommit)),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Control plane COMMIT cancellation timed out')), 350);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };

  let controlPool: Pool | null = null;
  const dbMode: 'postgres' | 'memory' = config.controlDatabaseUrl
    ? 'postgres'
    : 'memory';

  if (config.controlDatabaseUrl) {
    controlPool = createControlPool({
      CONTROL_DATABASE_URL: config.controlDatabaseUrl,
      OPCORBIT_CTRL_LOCK_TIMEOUT_MS: String(config.lockTimeoutMs ?? 150),
      OPCORBIT_CTRL_STATEMENT_TIMEOUT_MS: String(
        config.statementTimeoutMs ?? 500,
      ),
    });

    try {
      const existing = await controlPool.query<{ partition_key: string; max_epoch: string }>(
        `SELECT partition_key, MAX(epoch_value)::text AS max_epoch
           FROM control_epochs
          GROUP BY partition_key`,
      );
      for (const row of existing.rows) {
        const maxEpoch = Number.parseInt(row.max_epoch, 10);
        raisePartitionEpochAtomic(view, row.partition_key, maxEpoch);
        partitionEpochWatermark.set(row.partition_key, maxEpoch);
        publishedEpochs.set(row.partition_key, maxEpoch);
      }
    } catch (err) {
      await controlPool.end();
      throw err;
    }
  }

  function reconcileWatermark(partitionKey: string, epoch: number): void {
    partitionEpochWatermark.set(partitionKey, Math.max(partitionEpochWatermark.get(partitionKey) ?? 0, epoch));
  }

  function requireSamePartition(stored: string, requested: string): void {
    if (stored !== requested) throw new RevocationCommandConflict('Command is already bound to another partition');
  }

  async function persistRevocationEpoch(
    req: ControlRevokeRequest,
    t0AcceptedAtNs: string,
  ): Promise<{ epoch: number; inserted: boolean }> {
    if (!controlPool) {
      const existing = memoryCommands.get(req.commandId);
      if (existing) {
        requireSamePartition(existing.partitionKey, req.partitionKey);
        return { epoch: existing.epochValue, inserted: false };
      }
      const nextEpoch = (partitionEpochWatermark.get(req.partitionKey) ?? 0) + 1;
      partitionEpochWatermark.set(req.partitionKey, nextEpoch);
      const entry: AppendOnlyMemoryEpochEntry = {
        seq: memoryEntries.length + 1,
        tenantId: req.tenantId,
        opportunityId: req.opportunityId,
        partitionKey: req.partitionKey,
        epochValue: nextEpoch,
        commandId: req.commandId,
        actorId: req.actorId,
        reason: req.reason,
        t0AcceptedAtNs,
        createdAt: new Date().toISOString(),
      };
      memoryEntries.push(entry);
      memoryCommands.set(req.commandId, entry);
      return { epoch: nextEpoch, inserted: true };
    }

    // Fast path: 1 short-tx append-only INSERT into control_epochs using
    // in-worker watermark, with bounded retry on concurrent epoch collisions.
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidateEpoch =
        (partitionEpochWatermark.get(req.partitionKey) ?? 0) + 1;
      try {
        const result = await controlPool.query<{ epoch_value: string }>(
          `INSERT INTO control_epochs (
             tenant_id,
             opportunity_id,
             partition_key,
             epoch_value,
             command_id,
             actor_id,
             reason,
             t0_accepted_at_ns
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING epoch_value::text AS epoch_value`,
          [
            req.tenantId,
            req.opportunityId,
            req.partitionKey,
            candidateEpoch,
            req.commandId,
            req.actorId,
            req.reason,
            t0AcceptedAtNs,
          ],
        );
        const persisted = Number.parseInt(
          result.rows[0]?.epoch_value ?? String(candidateEpoch),
          10,
        );
        reconcileWatermark(req.partitionKey, persisted);
        return { epoch: persisted, inserted: true };
      } catch (err) {
        if (isPgErrorCode(err, '23505')) {
          const constraint = getPgConstraint(err);
          if (constraint === 'control_epochs_command_uidx') {
            const existing = await controlPool.query<{ partition_key: string; epoch_value: string }>(
              `SELECT partition_key, epoch_value::text AS epoch_value
                 FROM control_epochs
                WHERE command_id = $1`,
              [req.commandId],
            );
            const previous = existing.rows[0];
            if (previous) {
              requireSamePartition(previous.partition_key, req.partitionKey);
              const epoch = Number.parseInt(previous.epoch_value, 10);
              reconcileWatermark(req.partitionKey, epoch);
              return { epoch, inserted: false };
            }
          }
          // Concurrent partition epoch bump: resync watermark and retry
          const maxRes = await controlPool.query<{ max_epoch: string }>(
            `SELECT COALESCE(MAX(epoch_value), 0)::text AS max_epoch
               FROM control_epochs
              WHERE partition_key = $1`,
            [req.partitionKey],
          );
          const dbMax = Number.parseInt(maxRes.rows[0]?.max_epoch ?? '0', 10);
          reconcileWatermark(req.partitionKey, dbMax);
          continue;
        }
        throw err;
      }
    }

    throw new Error(
      `Failed to append control_epochs row for ${req.partitionKey} after retries`,
    );
  }

  function getEventLoopDelayP99Ms(): number {
    const p99Ns = loopMonitor.percentile(99);
    if (!Number.isFinite(p99Ns) || p99Ns <= 0) {
      return 0;
    }
    return Number((p99Ns / 1_000_000).toFixed(3));
  }

  const revokedSessionIds = new Set<string>();

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0];

    if (method === 'GET' && urlPath === CONTROL_HEALTH_PATH) {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        threadId,
        dbMode,
        globalEpoch: readGlobalEpochSync(view),
        lastHeartbeatAtMs: readHeartbeatMsSync(view),
        eventLoopDelayP99Ms: getEventLoopDelayP99Ms(),
      });
      return;
    }

    // P0-2: Out-of-loop session logout revocation registration (server-only token required)
    if (method === 'POST' && urlPath === CONTROL_SESSION_LOGOUT_PATH) {
      if (!verifyControlAuthToken(req, expectedAuthToken)) {
        sendJson(res, 401, {
          ok: false,
          code: 'CONTROL_UNAUTHORIZED',
          message: `Missing or invalid ${CONTROL_AUTH_TOKEN_HEADER} authentication header`,
        });
        return;
      }
      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_REQUEST_BODY',
          message: err instanceof Error ? err.message : 'Bad request body',
        });
        return;
      }
      const sessionId =
        parsedBody &&
        typeof parsedBody === 'object' &&
        typeof (parsedBody as { sessionId?: unknown }).sessionId === 'string'
          ? (parsedBody as { sessionId: string }).sessionId.trim()
          : '';
      if (!sessionId) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SESSION_ID',
          message: 'sessionId string is required',
        });
        return;
      }
      revokedSessionIds.add(sessionId);
      try {
        await cancelMatchingActiveCommits({ sessionId });
      } catch {
        sendJson(res, 503, { ok: false, code: 'CONTROL_CANCELLATION_FAILED' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        revokedSessionId: sessionId,
        revokedCount: revokedSessionIds.size,
      });
      return;
    }

    if (method === 'POST' && urlPath === CONTROL_REVOKE_PATH) {
      if (!verifyControlAuthToken(req, expectedAuthToken)) {
        sendJson(res, 401, {
          ok: false,
          code: 'CONTROL_UNAUTHORIZED',
          message: `Missing or invalid ${CONTROL_AUTH_TOKEN_HEADER} authentication header`,
        });
        return;
      }

      const rawVerifiedSession = req.headers[CONTROL_VERIFIED_SESSION_HEADER];
      const verifiedSessionId = Array.isArray(rawVerifiedSession)
        ? rawVerifiedSession[0]?.trim()
        : rawVerifiedSession?.trim();
      if (verifiedSessionId && revokedSessionIds.has(verifiedSessionId)) {
        sendJson(res, 401, {
          ok: false,
          code: 'SESSION_REVOKED',
          message: 'Session has been logged out / revoked',
          clearClientCache: true,
        });
        return;
      }

      const t0AcceptedAtNs = process.hrtime.bigint();
      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_REQUEST_BODY',
          message: err instanceof Error ? err.message : 'Bad request body',
        });
        return;
      }

      const parsedReq = ControlRevokeRequestSchema.safeParse(parsedBody);
      if (!parsedReq.success) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_REVOKE_SCHEMA',
          message:
            parsedReq.error.issues[0]?.message ??
            'Invalid control revocation payload',
        });
        return;
      }

      const revokeReq = parsedReq.data;

      // P0/P1 Opus Fix: Bind revoke payload tenantId & actorId to edge-verified session identity
      const rawVerifiedTenant = req.headers[CONTROL_VERIFIED_TENANT_HEADER];
      const verifiedTenantId = Array.isArray(rawVerifiedTenant)
        ? rawVerifiedTenant[0]?.trim()
        : rawVerifiedTenant?.trim();
      const rawVerifiedActor = req.headers[CONTROL_VERIFIED_ACTOR_HEADER];
      const verifiedActorId = Array.isArray(rawVerifiedActor)
        ? rawVerifiedActor[0]?.trim()
        : rawVerifiedActor?.trim();

      if (verifiedTenantId && revokeReq.tenantId !== verifiedTenantId) {
        sendJson(res, 403, {
          ok: false,
          code: 'FORBIDDEN_ACTOR_OR_TENANT_MISMATCH',
          message: `Revocation tenantId "${revokeReq.tenantId}" does not match verified session tenant`,
        });
        return;
      }
      if (verifiedActorId && revokeReq.actorId !== verifiedActorId) {
        sendJson(res, 403, {
          ok: false,
          code: 'FORBIDDEN_ACTOR_OR_TENANT_MISMATCH',
          message: `Revocation actorId "${revokeReq.actorId}" does not match verified session actor`,
        });
        return;
      }

      const expectedPartitionKey = `${revokeReq.tenantId}:${revokeReq.opportunityId ?? '*'}`;
      if (revokeReq.partitionKey !== expectedPartitionKey) {
        sendJson(res, 400, {
          ok: false,
          code: 'PARTITION_KEY_MISMATCH',
          message: `partitionKey "${revokeReq.partitionKey}" must match "${expectedPartitionKey}"`,
        });
        return;
      }

      const processRevocation = async (): Promise<ControlRevokeResponse> => {
        const { epoch, inserted } = await persistRevocationEpoch(revokeReq, t0AcceptedAtNs.toString());
        const { partitionKey } = revokeReq;
        const shouldPublish = inserted && epoch > (publishedEpochs.get(partitionKey) ?? 0);
        const bucketEpoch = shouldPublish
          ? publishRevocationEpochAtomic(view, partitionKey, epoch).bucketEpoch
          : raisePartitionEpochAtomic(view, partitionKey, epoch);
        const t1EpochPublishedAtNs = process.hrtime.bigint();

        if (shouldPublish) publishedEpochs.set(partitionKey, epoch);
        if (!completedFences.has(revokeReq.commandId)) {
          const frame = ExecutorControlFrameSchema.parse({
            ipcVersion: EXECUTOR_IPC_VERSION,
            frameType: 'control.revoke_now',
            channel: 'control_fd',
            runId: `ctrl_${revokeReq.commandId}`.slice(0, 128),
            controlEpoch: bucketEpoch,
            sentAtNs: t1EpochPublishedAtNs.toString(),
          });
          // Closure belongs to the individual port, not to its replacement on retry.
          if (broadcast.port !== config.controlPort) broadcast = watchControlPort(config.controlPort);
          if (broadcast.closed) throw new Error('Control plane port closed');
          const posted: unknown = broadcast.port.postMessage({
            frame,
            commandId: revokeReq.commandId,
            tenantId: revokeReq.tenantId,
            opportunityId: revokeReq.opportunityId,
            partitionKey,
            reason: revokeReq.reason,
            t0AcceptedAtNs: t0AcceptedAtNs.toString(),
            t1EpochPublishedAtNs: t1EpochPublishedAtNs.toString(),
          } satisfies ControlRevocationSignal);
          // MessagePort declares void. Some Node versions also report a boolean.
          if (posted !== undefined && posted !== true) throw new Error('Control plane broadcast failed');

          // Complete the cancellation fence before acknowledging any concurrent retry.
          const previous = partitionCancellation.get(partitionKey);
          const cancellation = Promise.all([
            previous,
            cancelMatchingActiveCommits({
              tenantId: revokeReq.tenantId,
              opportunityId: revokeReq.opportunityId,
            }),
          ]).then(() => {
            completedFences.add(revokeReq.commandId);
          }).finally(() => {
            if (partitionCancellation.get(partitionKey) === cancellation) {
              partitionCancellation.delete(partitionKey);
            }
          });
          partitionCancellation.set(partitionKey, cancellation);
        }
        await partitionCancellation.get(partitionKey);

        const localEffectLatencyMs = Number(
          (Number(t1EpochPublishedAtNs - t0AcceptedAtNs) / 1_000_000).toFixed(
            3,
          ),
        );

        return ControlRevokeResponseSchema.parse({
          ok: true,
          endpoint: CONTROL_REVOKE_PATH,
          controlIngressBypassedMainLoop: true,
          partitionKey,
          newControlEpoch: bucketEpoch,
          t0AcceptedAtNs: t0AcceptedAtNs.toString(),
          t1EpochPublishedAtNs: t1EpochPublishedAtNs.toString(),
          localEffectLatencyMs,
          eventLoopDelayP99Ms: getEventLoopDelayP99Ms(),
          atomicsPublished: true,
        });
      };

      try {
        const { commandId, partitionKey } = revokeReq;
        const pending = pendingRevocations.get(commandId);
        if (pending) {
          requireSamePartition(pending.partitionKey, partitionKey);
          sendJson(res, 200, await pending.result);
        } else {
          const result = processRevocation().catch((err: unknown) => {
            if (err instanceof RangeError) setControlHealthSync(view, CONTROL_HEALTH_FAULTED);
            if (isPgErrorCode(err, '55P03') || isPgErrorCode(err, '57014')) {
              // A persistence timeout still fences local egress once for this attempt.
              publishRevocationEpochAtomic(view, partitionKey);
            }
            throw err;
          }).finally(() => pendingRevocations.delete(commandId));
          pendingRevocations.set(commandId, { partitionKey, result });
          sendJson(res, 200, await result);
        }
      } catch (err) {
        if (err instanceof RevocationCommandConflict) {
          sendJson(res, 409, { ok: false, code: 'CONTROL_COMMAND_CONFLICT', message: err.message });
          return;
        }
        sendJson(res, 503, {
          ok: false,
          code: 'CONTROL_PERSISTENCE_FAILED',
          message:
            err instanceof Error
              ? err.message
              : 'Control plane persistence error',
        });
      }
      return;
    }

    sendJson(res, 404, {
      ok: false,
      code: 'NOT_FOUND',
      message: 'Control plane endpoint not found',
    });
  });

  // Bind dedicated loopback TCP port or Unix domain socket
  let host: string | null = null;
  let port: number | null = null;
  let socketPath: string | null = null;
  let endpointUrl = '';

  const listenOptions = config.socketPath
    ? { path: config.socketPath }
    : { host: config.bindHost ?? '127.0.0.1', port: config.bindPort ?? 0 };
  const listen = () => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenOptions, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    if (config.socketPath && !config.socketPath.startsWith('\0') && process.platform !== 'win32') {
      await listenOnUnixSocket(config.socketPath, listen);
    } else {
      await listen();
    }
  } catch (err) {
    await controlPool?.end();
    throw err;
  }
  if (config.socketPath) {
    socketPath = config.socketPath;
    endpointUrl = `unix://${socketPath}${CONTROL_REVOKE_PATH}`;
  } else {
    const addr = server.address() as AddressInfo;
    host = addr.address;
    port = addr.port;
    endpointUrl = `http://${host}:${port}${CONTROL_REVOKE_PATH}`;
  }
  loopMonitor.enable();

  // Publish initial heartbeat and mark control plane healthy
  let heartbeatPaused = false;
  writeHeartbeatSync(view, Date.now());
  setControlHealthSync(view, CONTROL_HEALTH_OK);

  const heartbeatIntervalMs = Math.max(10, config.heartbeatIntervalMs ?? 50);
  const heartbeatTimer = setInterval(() => {
    if (!heartbeatPaused) {
      writeHeartbeatSync(view, Date.now());
    }
  }, heartbeatIntervalMs);

  let shutdownPromise: Promise<void> | undefined;
  async function shutdownRuntime(): Promise<void> {
    clearInterval(heartbeatTimer);
    setControlHealthSync(view, CONTROL_HEALTH_SHUTTING_DOWN);
    loopMonitor.disable();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

    if (controlPool) {
      await controlPool.end();
    }

    if (cancelPools.size > 0) {
      const pools = Array.from(cancelPools.values());
      cancelPools.clear();
      await Promise.allSettled(pools.map((p) => p.end()));
    }
    activePgCommits.clear();

    try {
      config.controlPort.close();
    } catch {
      // Ignore already-closed port
    }
  }

  return {
    server,
    host,
    port,
    socketPath,
    endpointUrl,
    dbMode,
    pauseHeartbeat: () => {
      heartbeatPaused = true;
    },
    resumeHeartbeat: () => {
      if (shutdownPromise) return;
      heartbeatPaused = false;
      writeHeartbeatSync(view, Date.now());
    },
    registerActivePgCommit: (commit) => {
      if (shutdownPromise) return;
      activePgCommits.set(commit.commitId, commit);
    },
    unregisterActivePgCommit: (commitId) => {
      activePgCommits.delete(commitId);
    },
    shutdown: () => (shutdownPromise ??= shutdownRuntime()),
  };
}

// Worker thread entrypoint (executes ONLY when spawned as a worker_threads Worker)
if (
  !isMainThread &&
  workerData &&
  typeof workerData === 'object' &&
  (workerData as Partial<ControlWorkerInitData>).__opcorbitControlWorker ===
    true
) {
  const initData = workerData as ControlWorkerInitData;
  const view = attachControlEpochMemory(
    initData.sharedBuffer,
    initData.bucketCount,
  );

  startControlWorkerRuntime(initData)
    .then((runtime) => {
      parentPort?.on('message', (msg: ControlWorkerInboundMessage) => {
        if (msg.type === 'pause_heartbeat') {
          runtime.pauseHeartbeat();
        } else if (msg.type === 'resume_heartbeat') {
          runtime.resumeHeartbeat();
        } else if (msg.type === 'register_active_pg_commit') {
          runtime.registerActivePgCommit(msg.commit);
        } else if (msg.type === 'unregister_active_pg_commit') {
          runtime.unregisterActivePgCommit(msg.commitId);
        } else if (msg.type === 'shutdown') {
          void runtime.shutdown().finally(() => {
            process.exit(0);
          });
        }
      });

      const readyMsg: ControlWorkerParentMessage = {
        type: 'ready',
        threadId,
        pid: process.pid,
        host: runtime.host,
        port: runtime.port,
        socketPath: runtime.socketPath,
        endpointUrl: runtime.endpointUrl,
        dbMode: runtime.dbMode,
      };
      parentPort?.postMessage(readyMsg);
    })
    .catch((err: unknown) => {
      setControlHealthSync(view, CONTROL_HEALTH_FAULTED);
      const fatalMsg: ControlWorkerParentMessage = {
        type: 'fatal',
        message: err instanceof Error ? err.message : String(err),
        code: (err as NodeJS.ErrnoException)?.code,
      };
      parentPort?.postMessage(fatalMsg);
      process.exit(1);
    });
}
