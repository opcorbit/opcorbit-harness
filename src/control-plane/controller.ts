import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, type MessagePort } from 'node:worker_threads';
import {
  CONTROL_REVOKE_PATH,
  ControlRevokeResponseSchema,
  type ControlRevokeRequest,
  type ControlRevokeResponse,
} from '@contracts/index';
import { createTransferableControlChannel } from './control-channel';
import {
  CONTROL_AUTH_TOKEN_HEADER,
  CONTROL_HEALTH_PATH,
  CONTROL_SESSION_LOGOUT_PATH,
  type ActivePgCommitRegistration,
  type ControlRevocationSignal,
  type ControlWorkerInboundMessage,
  type ControlWorkerInitData,
  type ControlWorkerParentMessage,
} from './control-worker';
import {
  CONTROL_HEALTH_FAULTED,
  CONTROL_HEALTH_OK,
  CONTROL_HEALTH_SHUTTING_DOWN,
  DEFAULT_MAX_HEARTBEAT_AGE_MS,
  DEFAULT_PARTITION_BUCKET_COUNT,
  assertNotRevokedSync,
  createControlEpochMemory,
  readControlHealthSync,
  readGlobalEpochSync,
  readHeartbeatMsSync,
  readPartitionEpochSync,
  setControlHealthSync,
  type ControlEpochMemoryView,
} from './epoch-memory';

export type ControlFdListener = (signal: ControlRevocationSignal) => void;

export interface StartControlPlaneOptions {
  bindHost?: string;
  bindPort?: number;
  socketPath?: string;
  /**
   * Required authentication token for POST /control/v1/revoke (`x-opcorbit-control-token`).
   * Defaults to `process.env.OPCORBIT_CONTROL_TOKEN` or a newly generated 32-byte CSPRNG token.
   */
  controlAuthToken?: string;
  controlDatabaseUrl?: string;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  bucketCount?: number;
  heartbeatIntervalMs?: number;
  defaultMaxHeartbeatAgeMs?: number;
  /**
   * When true (default), binds this control plane instance as the active
   * default controller for module-level helpers (`assertEgressAllowedSync`,
   * `registerControlFdListener`, `stopControlPlane`).
   */
  registerAsActive?: boolean;
}

export interface ControlPlaneHandle {
  readonly view: ControlEpochMemoryView;
  readonly worker: Worker;
  readonly controlPort: MessagePort;
  readonly threadId: number;
  readonly host: string | null;
  readonly port: number | null;
  readonly socketPath: string | null;
  readonly endpointUrl: string;
  readonly controlAuthToken: string;
  readonly dbMode: 'postgres' | 'memory';
  readonly defaultMaxHeartbeatAgeMs: number;
  registerControlFdListener: (listener: ControlFdListener) => () => void;
  assertEgressAllowedSync: (
    partitionKey: string,
    expectedEpoch: number,
    maxHeartbeatAgeMs?: number,
    nowMs?: number,
  ) => void;
  getGlobalEpoch: () => number;
  getPartitionEpoch: (partitionKey: string) => number;
  getHeartbeatAgeMs: (nowMs?: number) => number;
  pauseHeartbeat: () => void;
  resumeHeartbeat: () => void;
  registerActivePgCommit: (commit: ActivePgCommitRegistration) => void;
  unregisterActivePgCommit: (commitId: string) => void;
  stop: () => Promise<void>;
}

let activeControlPlane: ControlPlaneHandle | null = null;

function resolveWorkerEntryPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, 'control-worker.ts');
}

/**
 * Spawns the dedicated `worker_threads` revocation control plane completely
 * outside the main Node event loop.
 */
export async function startControlPlane(
  options: StartControlPlaneOptions = {},
): Promise<ControlPlaneHandle> {
  const bucketCount = options.bucketCount ?? DEFAULT_PARTITION_BUCKET_COUNT;
  const defaultMaxHeartbeatAgeMs =
    options.defaultMaxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS;
  const controlAuthToken =
    options.controlAuthToken?.trim() ||
    process.env.OPCORBIT_CONTROL_TOKEN?.trim() ||
    randomBytes(32).toString('hex');

  const view = createControlEpochMemory(bucketCount, 1);
  const { sender, receiver: controlPort } = createTransferableControlChannel(() => {
    if (readControlHealthSync(view) === CONTROL_HEALTH_OK) {
      setControlHealthSync(view, CONTROL_HEALTH_FAULTED);
    }
  });
  const workerEntryPath = resolveWorkerEntryPath();

  const initData: ControlWorkerInitData = {
    __opcorbitControlWorker: true,
    sharedBuffer: view.buffer,
    bucketCount,
    bindHost: options.bindHost,
    bindPort: options.bindPort,
    socketPath: options.socketPath,
    controlAuthToken,
    controlDatabaseUrl: options.controlDatabaseUrl,
    lockTimeoutMs: options.lockTimeoutMs,
    statementTimeoutMs: options.statementTimeoutMs,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    controlSender: sender,
  };

  // Bootstrap worker inside its own V8 isolate & libuv event loop.
  // Registers tsx CJS loader for .ts sources (works identically in Vitest,
  // Node 24, and Next.js runtime) and falls back cleanly for precompiled .js.
  const bootstrapCode = `
    const entry = ${JSON.stringify(workerEntryPath)};
    if (entry.endsWith('.ts')) {
      const { register } = require('tsx/cjs/api');
      register();
    }
    require(entry);
  `;

  const worker = new Worker(bootstrapCode, {
    eval: true,
    workerData: initData,
    transferList: [sender.port],
  });

  const readyInfo = await new Promise<
    Extract<ControlWorkerParentMessage, { type: 'ready' }>
  >((resolve, reject) => {
    const onMessage = (msg: ControlWorkerParentMessage) => {
      if (msg.type === 'ready') {
        cleanup();
        resolve(msg);
      } else if (msg.type === 'fatal') {
        cleanup();
        reject(Object.assign(new Error(`Control plane worker failed to start: ${msg.message}`), {
          code: msg.code,
        }));
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onExit = (code: number) => {
      cleanup();
      reject(
        new Error(`Control plane worker exited prematurely with code ${code}`),
      );
    };
    const cleanup = () => {
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
  }).catch(async (err: unknown) => {
    controlPort.close();
    await worker.terminate();
    throw err;
  });

  const listeners = new Set<ControlFdListener>();
  controlPort.on('message', (signal: ControlRevocationSignal) => {
    for (const listener of listeners) {
      try {
        listener(signal);
      } catch {
        // Control listeners must not crash revocation fan-out
      }
    }
  });
  controlPort.start();

  let stopPromise: Promise<void> | undefined;

  const handle: ControlPlaneHandle = {
    view,
    worker,
    controlPort,
    threadId: readyInfo.threadId,
    host: readyInfo.host,
    port: readyInfo.port,
    socketPath: readyInfo.socketPath,
    endpointUrl: readyInfo.endpointUrl,
    controlAuthToken,
    dbMode: readyInfo.dbMode,
    defaultMaxHeartbeatAgeMs,

    registerControlFdListener(listener: ControlFdListener): () => void {
      if (!stopPromise && worker.threadId !== -1) listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    assertEgressAllowedSync(
      partitionKey: string,
      expectedEpoch: number,
      maxHeartbeatAgeMs: number = defaultMaxHeartbeatAgeMs,
      nowMs: number = Date.now(),
    ): void {
      assertNotRevokedSync(
        view,
        partitionKey,
        expectedEpoch,
        maxHeartbeatAgeMs,
        nowMs,
      );
    },

    getGlobalEpoch(): number {
      return readGlobalEpochSync(view);
    },

    getPartitionEpoch(partitionKey: string): number {
      return readPartitionEpochSync(view, partitionKey);
    },

    getHeartbeatAgeMs(nowMs: number = Date.now()): number {
      const hb = readHeartbeatMsSync(view);
      return hb <= 0 ? Number.POSITIVE_INFINITY : nowMs - hb;
    },

    pauseHeartbeat(): void {
      const msg: ControlWorkerInboundMessage = { type: 'pause_heartbeat' };
      worker.postMessage(msg);
    },

    resumeHeartbeat(): void {
      const msg: ControlWorkerInboundMessage = { type: 'resume_heartbeat' };
      worker.postMessage(msg);
    },

    registerActivePgCommit(commit: ActivePgCommitRegistration): void {
      if (stopPromise || worker.threadId === -1) return;
      try {
        const msg: ControlWorkerInboundMessage = {
          type: 'register_active_pg_commit',
          commit,
        };
        worker.postMessage(msg);
      } catch {
        // Ignore if worker is already terminating
      }
    },

    unregisterActivePgCommit(commitId: string): void {
      if (stopPromise || worker.threadId === -1) return;
      try {
        const msg: ControlWorkerInboundMessage = {
          type: 'unregister_active_pg_commit',
          commitId,
        };
        worker.postMessage(msg);
      } catch {
        // Ignore if worker is already terminating
      }
    },

    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      if (worker.threadId === -1) return Promise.resolve();
      setControlHealthSync(view, CONTROL_HEALTH_SHUTTING_DOWN);
      stopPromise = new Promise<void>((resolve, reject) => {
        const terminate = () => {
          worker.terminate().then(() => resolve(), reject);
        };
        const timeout = setTimeout(terminate, 2_000);
        worker.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
        try {
          const msg: ControlWorkerInboundMessage = { type: 'shutdown' };
          worker.postMessage(msg);
        } catch {
          clearTimeout(timeout);
          terminate();
        }
      });
      // Draining an accepted signal can call stop() again from its listener.
      closeHandle();
      return stopPromise;
    },
  };

  function closeHandle(): void {
    if (activeControlPlane === handle) activeControlPlane = null;
    controlPort.close();
    listeners.clear();
  }

  const onWorkerFailure = () => {
    if (!stopPromise) setControlHealthSync(view, CONTROL_HEALTH_FAULTED);
    closeHandle();
  };
  worker.on('error', onWorkerFailure);
  worker.once('exit', onWorkerFailure);

  if (options.registerAsActive ?? true) {
    activeControlPlane = handle;
  }

  return handle;
}

export function getActiveControlPlane(): ControlPlaneHandle | null {
  return activeControlPlane;
}

export function registerActivePgCommitInControlPlane(
  commit: ActivePgCommitRegistration,
  handle: ControlPlaneHandle | null = activeControlPlane,
): void {
  handle?.registerActivePgCommit(commit);
}

export function unregisterActivePgCommitInControlPlane(
  commitId: string,
  handle: ControlPlaneHandle | null = activeControlPlane,
): void {
  handle?.unregisterActivePgCommit(commitId);
}

export function registerControlFdListener(
  listener: ControlFdListener,
  handle: ControlPlaneHandle | null = activeControlPlane,
): () => void {
  if (!handle) {
    throw new Error('Control plane is not started');
  }
  return handle.registerControlFdListener(listener);
}

/**
 * Lowest egress write-layer synchronous check (for K1 egress & B1 commands).
 * Fails closed immediately if control plane is not started, unhealthy,
 * heartbeat expired, or partition/tenant epoch has advanced.
 */
export function assertEgressAllowedSync(
  partitionKey: string,
  expectedEpoch: number,
  maxHeartbeatAgeMs?: number,
  handle: ControlPlaneHandle | null = activeControlPlane,
): void {
  if (!handle) {
    throw new Error('Control plane is not started; failing closed');
  }
  handle.assertEgressAllowedSync(
    partitionKey,
    expectedEpoch,
    maxHeartbeatAgeMs,
  );
}

export async function stopControlPlane(
  handle: ControlPlaneHandle | null = activeControlPlane,
): Promise<void> {
  if (!handle) return;
  await handle.stop();
}

export interface ControlIngressTarget {
  host?: string | null;
  port?: number | null;
  socketPath?: string | null;
  controlAuthToken?: string | null;
}

/**
 * Direct HTTP client for POST /control/v1/revoke over isolated loopback TCP
 * or Unix domain socket (bypasses main /api/v1).
 */
export function sendControlRevokeRequest(
  target: ControlIngressTarget,
  payload: ControlRevokeRequest,
): Promise<ControlRevokeResponse> {
  const body = JSON.stringify(payload);
  const token =
    target.controlAuthToken !== undefined
      ? target.controlAuthToken
      : (process.env.OPCORBIT_CONTROL_TOKEN ?? null);

  const headers: http.OutgoingHttpHeaders = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  };
  if (token && token.length > 0) {
    headers[CONTROL_AUTH_TOKEN_HEADER] = token;
  }

  return new Promise((resolve, reject) => {
    const reqOptions: http.RequestOptions = target.socketPath
      ? {
          socketPath: target.socketPath,
          path: CONTROL_REVOKE_PATH,
          method: 'POST',
          headers,
        }
      : {
          hostname: target.host ?? '127.0.0.1',
          port: target.port ?? 0,
          path: CONTROL_REVOKE_PATH,
          method: 'POST',
          headers,
        };

    const req = http.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          reject(
            new Error(
              `Control plane returned non-JSON status=${res.statusCode}: ${raw}`,
            ),
          );
          return;
        }
        if (res.statusCode !== 200) {
          reject(
            new Error(
              `Control plane revoke failed (status=${res.statusCode}): ${raw}`,
            ),
          );
          return;
        }
        try {
          resolve(ControlRevokeResponseSchema.parse(parsed));
        } catch (err) {
          reject(err);
        }
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

export function fetchControlHealth(
  target: ControlIngressTarget,
): Promise<{
  ok: boolean;
  pid: number;
  threadId: number;
  dbMode: 'postgres' | 'memory';
  globalEpoch: number;
  lastHeartbeatAtMs: number;
  eventLoopDelayP99Ms: number;
}> {
  return new Promise((resolve, reject) => {
    const reqOptions: http.RequestOptions = target.socketPath
      ? {
          socketPath: target.socketPath,
          path: CONTROL_HEALTH_PATH,
          method: 'GET',
        }
      : {
          hostname: target.host ?? '127.0.0.1',
          port: target.port ?? 0,
          path: CONTROL_HEALTH_PATH,
          method: 'GET',
        };

    const req = http.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve(JSON.parse(raw));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * P0-2: Pushes a logged-out `sessionId` to the out-of-event-loop control plane
 * (`POST /control/v1/sessions/logout`) using the server-only `x-opcorbit-control-token`.
 * Never blocks logout if no live control worker is bound (e.g. isolated unit tests).
 */
export function notifyControlPlaneSessionLogout(
  sessionId: string,
  override?: {
    target?: ControlIngressTarget;
    controlAuthToken?: string;
  },
): Promise<boolean> {
  const trimmedSessionId = sessionId.trim();
  if (!trimmedSessionId) return Promise.resolve(false);

  const ctrl = activeControlPlane;
  const socketPath =
    override?.target?.socketPath ??
    ctrl?.socketPath ??
    process.env.OPCORBIT_CONTROL_SOCKET?.trim() ??
    undefined;
  const port =
    override?.target?.port ??
    ctrl?.port ??
    (process.env.OPCORBIT_CONTROL_PORT
      ? Number.parseInt(process.env.OPCORBIT_CONTROL_PORT, 10)
      : undefined);
  const host =
    override?.target?.host ??
    ctrl?.host ??
    process.env.OPCORBIT_CONTROL_HOST?.trim() ??
    '127.0.0.1';
  const authToken =
    override?.controlAuthToken?.trim() ??
    ctrl?.controlAuthToken ??
    process.env.OPCORBIT_CONTROL_TOKEN?.trim() ??
    '';

  if (!authToken || (!socketPath && (!port || !Number.isFinite(port)))) {
    return Promise.resolve(false);
  }

  const body = JSON.stringify({ sessionId: trimmedSessionId });
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    [CONTROL_AUTH_TOKEN_HEADER]: authToken,
  };

  const reqOptions: http.RequestOptions = socketPath
    ? {
        socketPath,
        path: CONTROL_SESSION_LOGOUT_PATH,
        method: 'POST',
        headers,
        timeout: 1000,
      }
    : {
        hostname: host,
        port,
        path: CONTROL_SESSION_LOGOUT_PATH,
        method: 'POST',
        headers,
        timeout: 1000,
      };

  return new Promise((resolve) => {
    const req = http.request(reqOptions, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.write(body);
    req.end();
  });
}
