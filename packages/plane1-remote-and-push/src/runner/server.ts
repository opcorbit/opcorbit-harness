import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MAX_TIMESTAMP_SKEW_MS,
  DEFAULT_NONCE_TTL_MS,
  NonceReplayGuard,
  verifyRunnerRequest,
} from './hmac';
import {
  RUNNER_FENCE_ENV_KEY,
  createSentinelPipe,
  detectRunnerContainmentLevel,
  discoverLiveRunnerProcesses,
  meetsContainmentPolicy,
  terminateProcessGroup,
  verifyProcessGroupOrphans,
  type SentinelPipeHandle,
} from './process-group';
import {
  ERR_RUNNER_COMMAND_FORBIDDEN,
  ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
  ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION,
  ERR_RUNNER_DISPATCH_NOT_FOUND,
  ERR_RUNNER_PAYLOAD_INVALID,
  ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
  ERR_RUNNER_STALE_CONTROL_EPOCH,
  type RunnerAbortReceipt,
  type RunnerAbortRequest,
  type RunnerDispatchRequest,
  type RunnerDispatchResponse,
  type RunnerEvent,
  type RunnerHealthResponse,
  type RunnerNodeRole,
  type RunnerOrphanProof,
  type RunnerPlane,
  type RunnerPlatform,
  type RunnerRevokeReceipt,
  type RunnerRevokeRequest,
} from './types';

const DISPATCH_ID_PATTERN = /^[A-Za-z0-9._:-]{3,128}$/;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_CONCURRENT_RUNS = 8;
const DEFAULT_RUN_TIMEOUT_MS = 60_000;
const MAX_RUN_TIMEOUT_MS = 300_000;
const DEFAULT_GRACE_PERIOD_MS = 800;
const MAX_BUFFERED_EVENTS_PER_RUN = 10_000;

const SENSITIVE_ENV_KEY_PATTERN = /(SECRET|TOKEN|PASSWORD|PASSCODE|API_KEY|PRIVATE_KEY|AUTH)/i;

function detectPlatform(): RunnerPlatform {
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

function buildSanitizedChildEnv(
  fenceToken: string,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const safeBaseKeys = ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'TERM'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of safeBaseKeys) {
    const val = process.env[key];
    if (typeof val === 'string') {
      env[key] = val;
    }
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (
        typeof v === 'string' &&
        k !== RUNNER_FENCE_ENV_KEY &&
        !SENSITIVE_ENV_KEY_PATTERN.test(k)
      ) {
        env[k] = v;
      }
    }
  }
  env[RUNNER_FENCE_ENV_KEY] = fenceToken;
  return env;
}

/**
 * Resolves a command path strictly to its canonical realpath and verifies it is an
 * existing regular executable file (P1-4). Never falls back to `path.basename`.
 */
export function resolveExecutableRealpath(commandPath: string): string | null {
  const trimmed = commandPath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return null;
  }
  try {
    const resolved = fs.realpathSync(trimmed);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      return null;
    }
    fs.accessSync(resolved, fs.constants.X_OK);
    return resolved;
  } catch {
    return null;
  }
}

interface ManagedRun {
  dispatchId: string;
  controlEpoch: number;
  command: string;
  args: readonly string[];
  pid: number;
  pgid: number;
  fenceToken: string;
  sentinelPipe: SentinelPipeHandle | null;
  trackedDescendantPids: Set<number>;
  descendantPollTimer: ReturnType<typeof setInterval> | null;
  descendantPollInFlight: boolean;
  naturalExitPromise: Promise<void> | null;
  startedAtMs: number;
  startedAtIso: string;
  gracePeriodMs: number;
  child: ChildProcess;
  childClosed: boolean;
  finished: boolean;
  finalizedByAbort: boolean;
  timedOut: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  lastOrphanProof?: RunnerOrphanProof;
  journaled: boolean;
  journalFailed: boolean;
  seq: number;
  events: RunnerEvent[];
  subscribers: Set<(event: RunnerEvent) => void>;
  abortPromise: Promise<RunnerAbortReceipt> | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  resolveClosed: () => void;
  closedPromise: Promise<void>;
}

type RunnerEventInput =
  | Omit<Extract<RunnerEvent, { type: 'started' }>, 'seq'>
  | Omit<Extract<RunnerEvent, { type: 'stdout' }>, 'seq'>
  | Omit<Extract<RunnerEvent, { type: 'stderr' }>, 'seq'>
  | Omit<Extract<RunnerEvent, { type: 'abort_requested' }>, 'seq'>
  | Omit<Extract<RunnerEvent, { type: 'exited' }>, 'seq'>;

export type DetachedRunnerEvent = RunnerEvent | {
  type: 'taken_over';
  dispatchId: string;
  seq: number;
  ts: string;
};

type DetachedJournalEventInput =
  RunnerEventInput | Omit<Extract<DetachedRunnerEvent, { type: 'taken_over' }>, 'seq'>;

export const DETACHED_JOURNAL_PAGE_SIZE = 32;

export interface DetachedJournalPage {
  nodeId: string;
  dispatchId: string;
  controlEpoch: number;
  leaseExpiresAt: number;
  afterSeq: number;
  head: number;
  state: 'live' | 'terminal' | 'unverifiable';
  terminalSeq: number;
  events: DetachedRunnerEvent[];
}

export function isDetachedRunnerEvent(value: unknown): value is DetachedRunnerEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  if (!Number.isSafeInteger(event.seq) || Number(event.seq) < 1 ||
      typeof event.dispatchId !== 'string' || typeof event.ts !== 'string' ||
      !Number.isFinite(Date.parse(event.ts))) return false;
  switch (event.type) {
    case 'started':
      return Number.isSafeInteger(event.pid) && Number(event.pid) > 0 &&
        Number.isSafeInteger(event.pgid) && Number(event.pgid) > 0 &&
        Number.isSafeInteger(event.controlEpoch) && Number(event.controlEpoch) >= 0;
    case 'taken_over':
      return true;
    case 'stdout':
    case 'stderr':
      return typeof event.chunk === 'string';
    case 'abort_requested':
      return typeof event.reason === 'string' && Number.isSafeInteger(event.controlEpoch) &&
        Number(event.controlEpoch) >= 0;
    case 'exited':
      return typeof event.status === 'string' && ['completed', 'failed', 'aborted', 'timed_out'].includes(event.status) &&
        (event.orphanProof === undefined || isDetachedOrphanProof(event.orphanProof)) &&
        (event.exitCode === null || Number.isSafeInteger(event.exitCode)) &&
        (event.signal === null || typeof event.signal === 'string') &&
        typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs >= 0;
    default:
      return false;
  }
}

function isDetachedOrphanProof(value: unknown): value is RunnerOrphanProof {
  if (!value || typeof value !== 'object') return false;
  const proof = value as Record<string, unknown>;
  return Number.isSafeInteger(proof.pgid) && Number(proof.pgid) > 0 &&
    Array.isArray(proof.survivingPids) && proof.survivingPids.every((pid) => Number.isSafeInteger(pid) && pid > 0) &&
    proof.survivingOrphanCount === proof.survivingPids.length &&
    typeof proof.verifiedZeroOrphans === 'boolean' && typeof proof.sentinelPipeClosed === 'boolean' &&
    (proof.containmentLevel === 'posix_pgid_fd_fence' || proof.containmentLevel === 'kernel_cgroup_v2') &&
    typeof proof.checkedAt === 'string' && Number.isFinite(Date.parse(proof.checkedAt));
}

type JournalRun = {
  node_id: string;
  control_epoch: number;
  lease_expires_at: number;
  head: number;
  terminal_seq: number;
};

class DetachedEventJournal {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    if (!path.isAbsolute(filename)) throw new Error('Runner journal requires an absolute persistent path.');
    this.db = new DatabaseSync(filename, { timeout: 2_000 });
    try {
      this.db.exec(`
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS detached_runs (
          dispatch_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, control_epoch INTEGER NOT NULL,
          lease_expires_at INTEGER NOT NULL, head INTEGER NOT NULL DEFAULT 0,
          terminal_seq INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS detached_stop_fences (
          dispatch_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, control_epoch INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS detached_events (
          dispatch_id TEXT NOT NULL REFERENCES detached_runs(dispatch_id), seq INTEGER NOT NULL,
          event TEXT NOT NULL, PRIMARY KEY (dispatch_id, seq)
        ) STRICT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  has(dispatchId: string): boolean {
    return this.db.prepare('SELECT 1 FROM detached_runs WHERE dispatch_id = ?').get(dispatchId) !== undefined;
  }

  isStopped(dispatchId: string): boolean {
    return this.db.prepare('SELECT 1 FROM detached_stop_fences WHERE dispatch_id = ?').get(dispatchId) !== undefined;
  }

  fenceStop(dispatchId: string, nodeId: string, controlEpoch: number): void {
    this.db.prepare(`
      INSERT INTO detached_stop_fences VALUES (?, ?, ?) ON CONFLICT (dispatch_id) DO NOTHING
    `).run(dispatchId, nodeId, controlEpoch);
  }

  reserve(dispatchId: string, nodeId: string, controlEpoch: number, leaseExpiresAt: number): boolean {
    return this.db.prepare(`
      INSERT INTO detached_runs (dispatch_id, node_id, control_epoch, lease_expires_at)
      SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM detached_stop_fences WHERE dispatch_id = ?)
      ON CONFLICT (dispatch_id) DO NOTHING
    `).run(dispatchId, nodeId, controlEpoch, leaseExpiresAt, dispatchId).changes === 1;
  }

  append(event: DetachedJournalEventInput, nodeId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const output = event.type === 'stdout' || event.type === 'stderr';
      const row = this.db.prepare(`
        UPDATE detached_runs SET head = head + 1,
          terminal_seq = CASE WHEN ? THEN head + 1 ELSE terminal_seq END
        WHERE dispatch_id = ? AND node_id = ? AND (terminal_seq = 0 OR ?)
        RETURNING head
      `).get(event.type === 'exited' ? 1 : 0, event.dispatchId, nodeId, output ? 1 : 0);
      if (!row) throw new Error('Runner journal append has no live reservation.');
      this.db.prepare('INSERT INTO detached_events VALUES (?, ?, ?)').run(
        event.dispatchId, row.head!, JSON.stringify({ ...event, seq: row.head }),
      );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  read(nodeId: string, dispatchId: string, afterSeq: number, now: number, live: boolean): DetachedJournalPage | null {
    // Read head and page in a single SQLite snapshot.
    this.db.exec('BEGIN');
    try {
      const row = this.db.prepare('SELECT * FROM detached_runs WHERE dispatch_id = ?')
        .get(dispatchId) as JournalRun | undefined;
      if (!row || row.node_id !== nodeId) return null;
      const page: DetachedJournalPage = {
        nodeId, dispatchId, afterSeq, head: row.head, controlEpoch: row.control_epoch,
        leaseExpiresAt: row.lease_expires_at, terminalSeq: row.terminal_seq, state: 'unverifiable', events: [],
      };
      if (now >= row.lease_expires_at || (!live && !row.terminal_seq) || afterSeq > row.head) return page;
      if (afterSeq > 0 && !this.db.prepare('SELECT 1 FROM detached_events WHERE dispatch_id = ? AND seq = ?')
          .get(dispatchId, afterSeq)) return page;
      const entries = this.db.prepare(`
        SELECT event FROM detached_events WHERE dispatch_id = ? AND seq > ? ORDER BY seq LIMIT ?
      `).all(dispatchId, afterSeq, DETACHED_JOURNAL_PAGE_SIZE);
      if (entries.length !== Math.min(row.head - afterSeq, DETACHED_JOURNAL_PAGE_SIZE)) return page;
      const events: DetachedRunnerEvent[] = [];
      for (const [index, entry] of entries.entries()) {
        const event: unknown = JSON.parse(String(entry.event));
        if (!isDetachedRunnerEvent(event) || event.dispatchId !== dispatchId || event.seq !== afterSeq + index + 1) return page;
        events.push(event);
      }
      return { ...page, events, state: row.terminal_seq ? 'terminal' : 'live' };
    } finally {
      this.db.exec('ROLLBACK');
    }
  }
}

export interface RemoteRunnerServerOptions {
  nodeId: string;
  sharedSecret: string;
  role?: RunnerNodeRole;
  plane?: RunnerPlane;
  platform?: RunnerPlatform;
  host?: string;
  port?: number;
  initialControlEpoch?: number;
  maxSkewMs?: number;
  nonceTtlMs?: number;
  maxBodyBytes?: number;
  maxConcurrentRuns?: number;
  defaultTimeoutMs?: number;
  defaultGracePeriodMs?: number;
  allowedCommands?: readonly string[];
  /** Absolute path on this node's persistent local filesystem. */
  detachedEventJournalPath?: string;
  now?: () => number;
}

export interface RunnerServerAddress {
  host: string;
  port: number;
  url: string;
}

export class RemoteRunnerServer {
  readonly nodeId: string;
  readonly role: RunnerNodeRole;
  readonly plane: RunnerPlane;
  readonly platform: RunnerPlatform;

  private readonly sharedSecret: string;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly maxSkewMs: number;
  private readonly maxBodyBytes: number;
  private readonly maxConcurrentRuns: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultGracePeriodMs: number;
  private readonly allowedCommands: ReadonlySet<string> | null;
  private readonly now: () => number;
  private readonly replayGuard: NonceReplayGuard;
  private readonly runs = new Map<string, ManagedRun>();
  private readonly spawning = new Set<string>();
  private readonly journalPath?: string;
  private journal?: DetachedEventJournal;
  private readonly activeStreams = new Set<ServerResponse>();
  private readonly createdAtMs: number;

  private minControlEpoch: number;
  private server: Server | null = null;
  private address: RunnerServerAddress | null = null;

  constructor(options: RemoteRunnerServerOptions) {
    if (!options.nodeId || options.nodeId.trim().length < 2) {
      throw new Error('RemoteRunnerServer requires a non-empty nodeId');
    }
    if (!options.sharedSecret || options.sharedSecret.length < 16) {
      throw new Error('RemoteRunnerServer requires sharedSecret (>= 16 chars)');
    }
    this.nodeId = options.nodeId.trim();
    this.sharedSecret = options.sharedSecret;
    this.role = options.role ?? 'plane1_mac_runner';
    this.plane = options.plane ?? 'plane1';
    this.platform = options.platform ?? detectPlatform();
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.minControlEpoch = Math.max(options.initialControlEpoch ?? 1, 0);
    this.maxSkewMs = options.maxSkewMs ?? DEFAULT_MAX_TIMESTAMP_SKEW_MS;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.maxConcurrentRuns = Math.max(
      options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS,
      1,
    );
    this.defaultTimeoutMs = Math.min(
      Math.max(options.defaultTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS, 500),
      MAX_RUN_TIMEOUT_MS,
    );
    this.defaultGracePeriodMs = Math.min(
      Math.max(options.defaultGracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS, 50),
      2_500,
    );
    this.allowedCommands = options.allowedCommands
      ? (() => {
          const canonicalSet = new Set<string>();
          for (const entry of options.allowedCommands) {
            const trimmed = entry.trim();
            if (!path.isAbsolute(trimmed)) {
              throw new Error(
                `allowedCommands entries MUST be absolute paths (received "${entry}"); basename allowlisting is forbidden.`,
              );
            }
            const resolved = resolveExecutableRealpath(trimmed);
            if (resolved) {
              canonicalSet.add(resolved);
            }
          }
          return canonicalSet;
        })()
      : null;
    this.journalPath = options.detachedEventJournalPath;
    this.now = options.now ?? (() => Date.now());
    this.replayGuard = new NonceReplayGuard({
      ttlMs: options.nonceTtlMs ?? DEFAULT_NONCE_TTL_MS,
    });
    this.createdAtMs = this.now();
  }

  getAddress(): RunnerServerAddress | null {
    return this.address;
  }

  getMinControlEpoch(): number {
    return this.minControlEpoch;
  }

  getActiveDispatchIds(): string[] {
    const active: string[] = [];
    for (const run of this.runs.values()) {
      if (!run.finished) {
        active.push(run.dispatchId);
      }
    }
    return active;
  }

  async start(): Promise<RunnerServerAddress> {
    if (this.server && this.address) {
      return this.address;
    }
    if (this.journalPath !== undefined) this.journal = new DetachedEventJournal(this.journalPath);
    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            ok: false,
            code: 'ERR_RUNNER_INTERNAL',
            message: err instanceof Error ? err.message : 'Internal server error',
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    }).catch((error: unknown) => {
      this.journal?.close();
      this.journal = undefined;
      throw error;
    });

    const bound = server.address() as AddressInfo | null;
    if (!bound || typeof bound === 'string') {
      server.close();
      throw new Error('Failed to bind RemoteRunnerServer TCP address');
    }

    this.server = server;
    this.address = {
      host: this.host,
      port: bound.port,
      url: `http://${this.host}:${bound.port}`,
    };
    return this.address;
  }

  async close(): Promise<void> {
    // End all live SSE streams first so HTTP server closes promptly
    for (const stream of this.activeStreams) {
      if (!stream.writableEnded) {
        stream.end();
      }
    }
    this.activeStreams.clear();

    // Terminate all active process groups cleanly with 0 surviving orphans
    const activeRuns = Array.from(this.runs.values()).filter((r) => !r.finished);
    await Promise.all(
      activeRuns.map((run) =>
        this.abortRunInternal(run, {
          reason: 'runner_server_shutdown',
          controlEpoch: this.minControlEpoch,
          gracePeriodMs: Math.min(run.gracePeriodMs, 300),
        }),
      ),
    );

    // Ensure all periodic timers & sentinel FIFO temp resources are fully disposed
    for (const run of this.runs.values()) {
      if (run.descendantPollTimer) {
        clearInterval(run.descendantPollTimer);
        run.descendantPollTimer = null;
      }
      if (run.timeoutTimer) {
        clearTimeout(run.timeoutTimer);
        run.timeoutTimer = null;
      }
      run.sentinelPipe?.dispose();
    }

    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.address = null;
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
    this.journal?.close();
    this.journal = undefined;
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  private async readRawBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > this.maxBodyBytes) {
        throw new Error('BODY_TOO_LARGE');
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  /**
   * Authorizes a command strictly by canonical executable realpath when `allowedCommands` is configured (P1-4).
   * Never matches by `path.basename` and rejects non-absolute paths, symlinks to disallowed binaries,
   * directories, and non-executable files.
   */
  private resolveAuthorizedCommand(command: string): string | null {
    if (!this.allowedCommands) {
      return command;
    }
    const resolved = resolveExecutableRealpath(command);
    if (!resolved) {
      return null;
    }
    return this.allowedCommands.has(resolved) ? resolved : null;
  }

  private recordDetachedEvent(run: ManagedRun, event: DetachedJournalEventInput): void {
    if (!run.journaled || run.journalFailed) return;
    try {
      if (!this.journal) throw new Error('Runner journal is closed.');
      this.journal.append(event, this.nodeId);
    } catch {
      run.journalFailed = true;
      if (!run.finished && !run.abortPromise) {
        queueMicrotask(() => {
          void this.abortRunInternal(run, {
            reason: 'detached_journal_unavailable', controlEpoch: run.controlEpoch,
            gracePeriodMs: run.gracePeriodMs,
          }).catch(() => {});
        });
      }
    }
  }

  private emitRunEvent(run: ManagedRun, eventWithoutSeq: RunnerEventInput): RunnerEvent {
    this.recordDetachedEvent(run, eventWithoutSeq);
    run.seq += 1;
    const fullEvent = { ...eventWithoutSeq, seq: run.seq } as RunnerEvent;
    run.events.push(fullEvent);
    if (run.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
      run.events.shift();
    }
    for (const subscriber of run.subscribers) {
      subscriber(fullEvent);
    }
    return fullEvent;
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathWithQuery = req.url ?? '/';
    const parsedUrl = new URL(pathWithQuery, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    let rawBody: Buffer;
    try {
      rawBody = await this.readRawBody(req);
    } catch (err) {
      if (err instanceof Error && err.message === 'BODY_TOO_LARGE') {
        this.sendJson(res, 413, {
          ok: false,
          code: ERR_RUNNER_PAYLOAD_INVALID,
          message: `Request body exceeded ${this.maxBodyBytes} byte limit.`,
        });
        return;
      }
      throw err;
    }

    // Mandatory HMAC-SHA256 + Anti-Replay check on EVERY route
    const auth = verifyRunnerRequest({
      secret: this.sharedSecret,
      method,
      pathWithQuery,
      rawBody,
      headers: req.headersDistinct,
      replayGuard: this.replayGuard,
      nowMs: this.now(),
      maxSkewMs: this.maxSkewMs,
    });

    if (!auth.ok) {
      this.sendJson(res, 401, {
        ok: false,
        code: auth.code,
        message: auth.message,
      });
      return;
    }

    if (method === 'GET' && pathname === '/v1/runner/health') {
      this.handleHealth(res);
      return;
    }

    if (method === 'POST' && pathname === '/v1/runner/dispatch') {
      await this.handleDispatch(rawBody, res);
      return;
    }

    if (method === 'POST' && pathname === '/v1/runner/revoke') {
      await this.handleRevoke(rawBody, res);
      return;
    }

    const eventsMatch = /^\/v1\/runner\/events\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && eventsMatch?.[1]) {
      const dispatchId = decodeURIComponent(eventsMatch[1]);
      this.handleEventsStream(req, res, dispatchId, parsedUrl);
      return;
    }

    const journalMatch = /^\/v1\/runner\/detached\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && journalMatch?.[1]) {
      const dispatchId = decodeURIComponent(journalMatch[1]);
      const afterSeq = Number(parsedUrl.searchParams.get('afterSeq') ?? 0);
      const expectedNode = parsedUrl.searchParams.get('nodeId');
      if (!DISPATCH_ID_PATTERN.test(dispatchId) || !Number.isSafeInteger(afterSeq) ||
          afterSeq < 0 || expectedNode !== this.nodeId) {
        this.sendJson(res, 400, { ok: false, code: ERR_RUNNER_PAYLOAD_INVALID });
        return;
      }
      const run = this.runs.get(dispatchId);
      const page = this.journal?.read(this.nodeId, dispatchId, afterSeq, this.now(),
        Boolean(run?.journaled && !run.finished && !run.journalFailed));
      if (!page) this.sendJson(res, 404, { ok: false, code: ERR_RUNNER_DISPATCH_NOT_FOUND });
      else this.sendJson(res, 200, page);
      return;
    }

    const abortMatch = /^\/v1\/runner\/abort\/([^/]+)$/.exec(pathname);
    if (method === 'POST' && abortMatch?.[1]) {
      const dispatchId = decodeURIComponent(abortMatch[1]);
      await this.handleAbort(dispatchId, rawBody, res);
      return;
    }

    this.sendJson(res, 404, {
      ok: false,
      code: 'ERR_RUNNER_ROUTE_NOT_FOUND',
      message: `Unknown route ${method} ${pathname}`,
    });
  }

  private handleHealth(res: ServerResponse): void {
    const activeIds = this.getActiveDispatchIds();
    const payload: RunnerHealthResponse = {
      ok: true,
      protocolVersion: 'v1',
      nodeId: this.nodeId,
      role: this.role,
      plane: this.plane,
      platform: this.platform,
      containmentLevel: detectRunnerContainmentLevel(),
      minControlEpoch: this.minControlEpoch,
      activeDispatchCount: activeIds.length,
      activeDispatchIds: activeIds,
      uptimeMs: Math.max(0, this.now() - this.createdAtMs),
      serverTime: new Date(this.now()).toISOString(),
    };
    this.sendJson(res, 200, payload);
  }

  private async handleDispatch(
    rawBody: Buffer,
    res: ServerResponse,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      this.sendJson(res, 400, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: 'Invalid JSON body for /v1/runner/dispatch.',
      });
      return;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      this.sendJson(res, 400, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: 'Dispatch payload must be a JSON object.',
      });
      return;
    }

    const body = parsed as Partial<RunnerDispatchRequest> & {
      detachedLeaseExpiresAt?: number;
      detachedNodeId?: string;
    };

    // Defense-in-depth hard lock: plane2_inference or non-plane1 MUST NEVER run self-use workers!
    const requestedPlane = body.plane ?? 'plane1';
    if (
      this.role !== 'plane1_mac_runner' ||
      this.plane !== 'plane1' ||
      requestedPlane !== 'plane1'
    ) {
      this.sendJson(res, 403, {
        ok: false,
        code: ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
        message: `Runner node "${this.nodeId}" (role="${this.role}", plane="${this.plane}") forbids self-use worker dispatch (requestedPlane="${requestedPlane}").`,
      });
      return;
    }

    if (body.requiredContainmentLevel !== undefined) {
      if (
        body.requiredContainmentLevel !== 'kernel_cgroup_v2' &&
        body.requiredContainmentLevel !== 'posix_pgid_fd_fence'
      ) {
        this.sendJson(res, 400, {
          ok: false,
          code: ERR_RUNNER_PAYLOAD_INVALID,
          message: `Invalid requiredContainmentLevel: ${String(body.requiredContainmentLevel)}`,
        });
        return;
      }
      const actualContainmentLevel = detectRunnerContainmentLevel();
      if (!meetsContainmentPolicy(actualContainmentLevel, body.requiredContainmentLevel)) {
        this.sendJson(res, 403, {
          ok: false,
          code: ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION,
          nodeId: this.nodeId,
          actualContainmentLevel,
          requiredContainmentLevel: body.requiredContainmentLevel,
          message: `Containment policy fail-closed: node "${this.nodeId}" provides "${actualContainmentLevel}", which does not satisfy required "${body.requiredContainmentLevel}".`,
        });
        return;
      }
    }

    if (
      typeof body.dispatchId !== 'string' ||
      !DISPATCH_ID_PATTERN.test(body.dispatchId)
    ) {
      this.sendJson(res, 400, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: 'dispatchId must match /^[A-Za-z0-9._:-]{3,128}$/.',
      });
      return;
    }

    if (typeof body.command !== 'string' || body.command.trim().length === 0) {
      this.sendJson(res, 400, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: 'command must be a non-empty executable string.',
      });
      return;
    }

    if (
      typeof body.controlEpoch !== 'number' ||
      !Number.isInteger(body.controlEpoch) ||
      body.controlEpoch < 0
    ) {
      this.sendJson(res, 400, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: 'controlEpoch must be a non-negative integer.',
      });
      return;
    }

    if (body.controlEpoch < this.minControlEpoch) {
      this.sendJson(res, 409, {
        ok: false,
        code: ERR_RUNNER_STALE_CONTROL_EPOCH,
        message: `Dispatch controlEpoch (${body.controlEpoch}) is older than node minControlEpoch (${this.minControlEpoch}).`,
        minControlEpoch: this.minControlEpoch,
      });
      return;
    }

    if (this.runs.has(body.dispatchId) || this.spawning.has(body.dispatchId) ||
        this.journal?.has(body.dispatchId) || this.journal?.isStopped(body.dispatchId)) {
      this.sendJson(res, 409, {
        ok: false,
        code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
        message: `dispatchId "${body.dispatchId}" already exists on node "${this.nodeId}". Duplicate re-dispatch is forbidden.`,
      });
      return;
    }

    const authorizedCommand = this.resolveAuthorizedCommand(body.command);
    if (!authorizedCommand) {
      this.sendJson(res, 403, {
        ok: false,
        code: ERR_RUNNER_COMMAND_FORBIDDEN,
        message: `Command "${body.command}" is not permitted by strict realpath runner command policy.`,
      });
      return;
    }

    const activeCount = this.getActiveDispatchIds().length;
    if (activeCount >= this.maxConcurrentRuns) {
      this.sendJson(res, 429, {
        ok: false,
        code: 'ERR_RUNNER_CAPACITY_EXCEEDED',
        message: `Runner node "${this.nodeId}" reached maxConcurrentRuns (${this.maxConcurrentRuns}).`,
      });
      return;
    }

    const args = Array.isArray(body.args)
      ? body.args.filter((item): item is string => typeof item === 'string')
      : [];
    const timeoutMs = Math.min(
      Math.max(body.timeoutMs ?? this.defaultTimeoutMs, 200),
      MAX_RUN_TIMEOUT_MS,
    );
    const gracePeriodMs = Math.min(
      Math.max(body.gracePeriodMs ?? this.defaultGracePeriodMs, 50),
      2_500,
    );

    const leaseExpiresAt = body.detachedLeaseExpiresAt;
    if (leaseExpiresAt !== undefined) {
      if (!Number.isSafeInteger(leaseExpiresAt) || leaseExpiresAt <= this.now() ||
          body.detachedNodeId !== this.nodeId || !this.journal) {
        this.sendJson(res, 409, { ok: false, code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH });
        return;
      }
      if (!this.journal.reserve(body.dispatchId, this.nodeId, body.controlEpoch, leaseExpiresAt)) {
        this.sendJson(res, 409, { ok: false, code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH });
        return;
      }
    }
    this.spawning.add(body.dispatchId);
    const fenceToken = `${body.dispatchId}:${randomBytes(12).toString('hex')}`;
    const childEnv = buildSanitizedChildEnv(fenceToken, body.env);
    let sentinelPipe: SentinelPipeHandle | null = null;

    // Spawn inside its own POSIX process group (`detached: true`) with shell disabled (no shell injection),
    // passing the sentinel FIFO write-end on fd 3 so descendants inherit it across setsid/env-scrub/reparenting.
    let child: ChildProcess;
    try {
      sentinelPipe = createSentinelPipe();
      child = spawn(authorizedCommand, args, {
        detached: true,
        shell: false,
        stdio: sentinelPipe
          ? ['ignore', 'pipe', 'pipe', sentinelPipe.childWriteFd]
          : ['ignore', 'pipe', 'pipe'],
        cwd: typeof body.cwd === 'string' && body.cwd.length > 0 ? body.cwd : undefined,
        env: childEnv,
      });
    } catch (err) {
      this.spawning.delete(body.dispatchId);
      sentinelPipe?.dispose();
      this.sendJson(res, 422, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: `Failed to spawn worker process: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    } finally {
      // Close server-side write copy IMMEDIATELY so EOF fires iff zero descendants hold fd 3!
      sentinelPipe?.closeParentWriteCopy();
    }

    const spawnPid = await new Promise<number>((resolve, reject) => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        let settled = false;
        const onSpawn = () => {
          if (settled) return;
          settled = true;
          child.removeListener('error', onError);
          resolve(child.pid!);
        };
        const onError = (err: Error) => {
          if (settled) return;
          settled = true;
          child.removeListener('spawn', onSpawn);
          reject(err);
        };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      } else {
        child.once('error', reject);
      }
    }).catch((err: unknown) => {
      sentinelPipe?.dispose();
      this.sendJson(res, 422, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: `Failed to spawn worker process: ${err instanceof Error ? err.message : String(err)}`,
      });
      return null;
    });

    this.spawning.delete(body.dispatchId);
    if (spawnPid === null) {
      return;
    }

    const startedAtMs = this.now();
    const startedAtIso = new Date(startedAtMs).toISOString();

    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const run: ManagedRun = {
      dispatchId: body.dispatchId,
      controlEpoch: body.controlEpoch,
      command: authorizedCommand,
      args,
      pid: spawnPid,
      pgid: spawnPid,
      fenceToken,
      sentinelPipe,
      trackedDescendantPids: new Set([spawnPid]),
      descendantPollTimer: null,
      descendantPollInFlight: false,
      naturalExitPromise: null,
      startedAtMs,
      startedAtIso,
      gracePeriodMs,
      child,
      childClosed: false,
      finished: false,
      finalizedByAbort: false,
      timedOut: false,
      exitCode: null,
      exitSignal: null,
      journaled: leaseExpiresAt !== undefined,
      journalFailed: false,
      seq: 0,
      events: [],
      subscribers: new Set(),
      abortPromise: null,
      timeoutTimer: null,
      resolveClosed,
      closedPromise,
    };

    // Eliminate the 150ms blind window (P0-3): sample immediately at t=0 and every 25ms,
    // keeping polling alive until final cleanup/abort finishes (NOT stopped on leader close!).
    // During leader-alive phase skip expensive lsof (leader itself holds fd 3) so t=0/25ms PPID
    // snapshots run at maximum speed; once leader closes or during abort, full sentinel lsof runs!
    const pollDescendants = async () => {
      if (run.finished || run.descendantPollInFlight) return;
      run.descendantPollInFlight = true;
      try {
        const state = await discoverLiveRunnerProcesses(run.pgid, {
          fenceToken: run.fenceToken,
          trackedPids: run.trackedDescendantPids,
          rootPid: run.pid,
          sentinelPipe: run.childClosed ? run.sentinelPipe : null,
        });
        for (const pid of state.survivingPids) {
          run.trackedDescendantPids.add(pid);
        }
      } catch {
        // Non-fatal periodic discovery error; abort performs full re-scan
      } finally {
        run.descendantPollInFlight = false;
      }
    };
    void pollDescendants();
    run.descendantPollTimer = setInterval(() => {
      void pollDescendants();
    }, 25);
    run.descendantPollTimer.unref?.();

    this.runs.set(run.dispatchId, run);

    this.emitRunEvent(run, {
      type: 'started',
      dispatchId: run.dispatchId,
      pid: run.pid,
      pgid: run.pgid,
      controlEpoch: run.controlEpoch,
      ts: startedAtIso,
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.emitRunEvent(run, {
        type: 'stdout',
        dispatchId: run.dispatchId,
        chunk,
        ts: new Date(this.now()).toISOString(),
      });
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.emitRunEvent(run, {
        type: 'stderr',
        dispatchId: run.dispatchId,
        chunk,
        ts: new Date(this.now()).toISOString(),
      });
    });

    run.timeoutTimer = setTimeout(() => {
      if (!run.finished) {
        run.timedOut = true;
        void this.abortRunInternal(run, {
          reason: `timeout_exceeded_${timeoutMs}ms`,
          controlEpoch: run.controlEpoch,
          gracePeriodMs: run.gracePeriodMs,
        });
      }
    }, timeoutMs);
    run.timeoutTimer.unref?.();

    child.once('close', (code, signal) => {
      run.childClosed = true;
      run.exitCode = code;
      run.exitSignal = signal;
      if (run.timeoutTimer) {
        clearTimeout(run.timeoutTimer);
        run.timeoutTimer = null;
      }
      run.resolveClosed();

      // Do NOT stop descendantPollTimer here; keep tracking until final sweep/abort completes!
      if (!run.abortPromise && !run.finished) {
        run.naturalExitPromise = this.finalizeNaturalExit(run);
      }
    });

    if (leaseExpiresAt !== undefined && (run.controlEpoch < this.minControlEpoch ||
        this.now() >= leaseExpiresAt || this.journal?.isStopped(run.dispatchId))) {
      await this.abortRunInternal(run, {
        reason: 'detached_admission_expired', controlEpoch: this.minControlEpoch,
        gracePeriodMs: run.gracePeriodMs,
      });
      this.sendJson(res, 409, { ok: false, code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH });
      return;
    }
    this.recordDetachedEvent(run, {
      type: 'taken_over', dispatchId: run.dispatchId, ts: new Date(this.now()).toISOString(),
    });
    if (run.journalFailed) {
      this.sendJson(res, 503, { ok: false, code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH });
      return;
    }

    const response: RunnerDispatchResponse = {
      ok: true,
      dispatchId: run.dispatchId,
      nodeId: this.nodeId,
      plane: 'plane1',
      role: 'plane1_mac_runner',
      pid: run.pid,
      pgid: run.pgid,
      controlEpoch: run.controlEpoch,
      status: 'running',
      startedAt: startedAtIso,
      eventsPath: `/v1/runner/events/${encodeURIComponent(run.dispatchId)}`,
      abortPath: `/v1/runner/abort/${encodeURIComponent(run.dispatchId)}`,
    };
    this.sendJson(res, 201, response);
  }

  private async finalizeNaturalExit(run: ManagedRun): Promise<void> {
    if (run.finished) return;
    // Check for any orphaned, fenced, or sentinel-pipe-holding escaped grandchildren left behind
    const orphanOpts = {
      fenceToken: run.fenceToken,
      trackedPids: run.trackedDescendantPids,
      rootPid: run.pid,
      sentinelPipe: run.sentinelPipe,
    };
    let orphanProof = await verifyProcessGroupOrphans(run.pgid, orphanOpts);
    if (!orphanProof.verifiedZeroOrphans && !run.abortPromise) {
      const cleanup = await terminateProcessGroup({
        child: run.child,
        pgid: run.pgid,
        isChildClosed: () => run.childClosed,
        fenceToken: run.fenceToken,
        trackedPids: run.trackedDescendantPids,
        sentinelPipe: run.sentinelPipe,
        gracePeriodMs: Math.min(run.gracePeriodMs, 300),
      });
      orphanProof = cleanup.orphanProof;
    }

    if (run.abortPromise) {
      // Abort took ownership of finalizing this run
      return;
    }

    if (run.descendantPollTimer) {
      clearInterval(run.descendantPollTimer);
      run.descendantPollTimer = null;
    }
    if (orphanProof.sentinelPipeClosed) {
      run.sentinelPipe?.dispose();
    }

    run.lastOrphanProof = orphanProof;
    run.finished = true;

    const status = run.timedOut
      ? 'timed_out'
      : run.finalizedByAbort
        ? 'aborted'
        : run.exitCode === 0
          ? 'completed'
          : 'failed';

    this.emitRunEvent(run, {
      type: 'exited',
      dispatchId: run.dispatchId,
      status,
      exitCode: run.exitCode,
      signal: run.exitSignal,
      durationMs: Math.max(0, this.now() - run.startedAtMs),
      orphanProof,
      ts: new Date(this.now()).toISOString(),
    });
  }

  private handleEventsStream(
    req: IncomingMessage,
    res: ServerResponse,
    dispatchId: string,
    parsedUrl: URL,
  ): void {
    const run = this.runs.get(dispatchId);
    if (!run) {
      this.sendJson(res, 404, {
        ok: false,
        code: ERR_RUNNER_DISPATCH_NOT_FOUND,
        message: `Dispatch "${dispatchId}" not found on node "${this.nodeId}".`,
      });
      return;
    }

    if (run.journaled) {
      this.sendJson(res, 409, { ok: false, code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH });
      return;
    }

    const headerLastEventId = req.headers['last-event-id'];
    const queryAfterSeq = parsedUrl.searchParams.get('afterSeq');
    const rawAfter =
      queryAfterSeq ??
      (typeof headerLastEventId === 'string' ? headerLastEventId : '0');
    const afterSeq = Number.isFinite(Number(rawAfter))
      ? Math.max(0, Math.floor(Number(rawAfter)))
      : 0;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    this.activeStreams.add(res);

    const writeEvent = (ev: RunnerEvent) => {
      if (res.writableEnded) return;
      res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    };

    let sawTerminal = false;
    for (const ev of run.events) {
      if (ev.seq > afterSeq) {
        writeEvent(ev);
        if (ev.type === 'exited') {
          sawTerminal = true;
        }
      }
    }

    if (sawTerminal || run.finished) {
      this.activeStreams.delete(res);
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }

    const subscriber = (ev: RunnerEvent) => {
      writeEvent(ev);
      if (ev.type === 'exited') {
        run.subscribers.delete(subscriber);
        this.activeStreams.delete(res);
        if (!res.writableEnded) {
          res.end();
        }
      }
    };

    run.subscribers.add(subscriber);
    req.once('close', () => {
      run.subscribers.delete(subscriber);
      this.activeStreams.delete(res);
    });
  }

  private async handleAbort(
    dispatchId: string,
    rawBody: Buffer,
    res: ServerResponse,
  ): Promise<void> {
    const run = this.runs.get(dispatchId);
    let body: RunnerAbortRequest & { detachedStopNodeId?: string } = {};
    if (rawBody.length > 0) {
      try {
        const parsed = JSON.parse(rawBody.toString('utf8'));
        if (typeof parsed === 'object' && parsed !== null) {
          body = parsed as RunnerAbortRequest;
        }
      } catch {
        this.sendJson(res, 400, {
          ok: false,
          code: ERR_RUNNER_PAYLOAD_INVALID,
          message: 'Invalid JSON body for /v1/runner/abort.',
        });
        return;
      }
    }

    if (body.detachedStopNodeId !== undefined) {
      if (!this.journal || body.detachedStopNodeId !== this.nodeId || !DISPATCH_ID_PATTERN.test(dispatchId) ||
          typeof body.controlEpoch !== 'number' || !Number.isSafeInteger(body.controlEpoch) ||
          body.controlEpoch < 0 || (run && (!run.journaled || body.controlEpoch < run.controlEpoch))) {
        this.sendJson(res, 409, { ok: false, code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH });
        return;
      }
      // Commit the fence before deciding whether there is already a child to terminate.
      this.journal.fenceStop(dispatchId, this.nodeId, body.controlEpoch);
    }
    if (!run) {
      this.sendJson(res, 404, {
        ok: false, code: ERR_RUNNER_DISPATCH_NOT_FOUND,
        message: `Dispatch "${dispatchId}" not found on node "${this.nodeId}".`,
      });
      return;
    }

    if (
      typeof body.controlEpoch === 'number' &&
      Number.isInteger(body.controlEpoch) &&
      body.controlEpoch > this.minControlEpoch
    ) {
      this.minControlEpoch = body.controlEpoch;
    }

    const receipt = await this.abortRunInternal(run, {
      reason: body.reason ?? 'remote_abort_requested',
      controlEpoch: body.controlEpoch ?? Math.max(run.controlEpoch, this.minControlEpoch),
      gracePeriodMs: body.gracePeriodMs ?? run.gracePeriodMs,
    });

    if (run.journalFailed) {
      this.sendJson(res, 503, { ok: false, code: ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH });
      return;
    }
    this.sendJson(res, 200, receipt);
  }

  private async handleRevoke(
    rawBody: Buffer,
    res: ServerResponse,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      this.sendJson(res, 400, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: 'Invalid JSON body for /v1/runner/revoke.',
      });
      return;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      this.sendJson(res, 400, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: 'Revoke payload must be a JSON object.',
      });
      return;
    }

    const body = parsed as Partial<RunnerRevokeRequest>;
    if (
      typeof body.controlEpoch !== 'number' ||
      !Number.isInteger(body.controlEpoch) ||
      body.controlEpoch < 0
    ) {
      this.sendJson(res, 400, {
        ok: false,
        code: ERR_RUNNER_PAYLOAD_INVALID,
        message: 'controlEpoch must be a non-negative integer.',
      });
      return;
    }

    const receipt = await this.revokeByControlEpoch({
      controlEpoch: body.controlEpoch,
      reason: body.reason ?? 'c01_control_epoch_revoked',
      gracePeriodMs: body.gracePeriodMs,
    });

    this.sendJson(res, 200, receipt);
  }

  async revokeByControlEpoch(
    request: RunnerRevokeRequest,
  ): Promise<RunnerRevokeReceipt> {
    const nextEpoch = Math.max(this.minControlEpoch, request.controlEpoch);
    this.minControlEpoch = nextEpoch;

    const targets = Array.from(this.runs.values()).filter(
      (run) => !run.finished && run.controlEpoch < nextEpoch,
    );

    const abortedDispatches = await Promise.all(
      targets.map((run) =>
        this.abortRunInternal(run, {
          reason: request.reason ?? 'c01_control_epoch_revoked',
          controlEpoch: nextEpoch,
          gracePeriodMs: request.gracePeriodMs ?? run.gracePeriodMs,
        }),
      ),
    );

    const totalSurvivingOrphans = abortedDispatches.reduce(
      (sum, item) => sum + item.survivingOrphanCount,
      0,
    );
    const allSentinelPipesClosed = abortedDispatches.every(
      (item) => item.sentinelPipeClosed,
    );

    return {
      ok: true,
      nodeId: this.nodeId,
      minControlEpoch: this.minControlEpoch,
      abortedDispatches,
      totalSurvivingOrphans,
      verifiedZeroOrphans:
        totalSurvivingOrphans === 0 &&
        allSentinelPipesClosed &&
        abortedDispatches.every((item) => item.verifiedZeroOrphans),
      allSentinelPipesClosed,
      containmentLevel: detectRunnerContainmentLevel(),
      revokedAt: new Date(this.now()).toISOString(),
    };
  }

  private abortRunInternal(
    run: ManagedRun,
    params: { reason: string; controlEpoch: number; gracePeriodMs: number },
  ): Promise<RunnerAbortReceipt> {
    if (run.abortPromise) {
      return run.abortPromise;
    }

    run.abortPromise = (async () => {
      if (run.timeoutTimer) {
        clearTimeout(run.timeoutTimer);
        run.timeoutTimer = null;
      }

      if (run.naturalExitPromise) {
        await run.naturalExitPromise.catch(() => {});
      }

      const orphanOpts = {
        fenceToken: run.fenceToken,
        trackedPids: run.trackedDescendantPids,
        rootPid: run.pid,
        sentinelPipe: run.sentinelPipe,
      };

      if (run.finished) {
        let orphanProof = await verifyProcessGroupOrphans(run.pgid, orphanOpts);
        let signalsSent: Array<'SIGTERM' | 'SIGKILL'> = [];
        let killDurationMs = 0;
        if (!orphanProof.verifiedZeroOrphans) {
          const cleanup = await terminateProcessGroup({
            child: run.child,
            pgid: run.pgid,
            isChildClosed: () => run.childClosed,
            fenceToken: run.fenceToken,
            trackedPids: run.trackedDescendantPids,
            sentinelPipe: run.sentinelPipe,
            gracePeriodMs: params.gracePeriodMs,
            hardDeadlineMs: 4_500,
          });
          orphanProof = cleanup.orphanProof;
          signalsSent = cleanup.signalsSent;
          killDurationMs = cleanup.killDurationMs;
        }
        if (run.descendantPollTimer) {
          clearInterval(run.descendantPollTimer);
          run.descendantPollTimer = null;
        }
        if (orphanProof.sentinelPipeClosed) {
          run.sentinelPipe?.dispose();
        }
        return {
          ok: true,
          dispatchId: run.dispatchId,
          nodeId: this.nodeId,
          pgid: run.pgid,
          status: 'already_exited',
          signalsSent,
          killDurationMs,
          survivingPids: orphanProof.survivingPids,
          survivingOrphanCount: orphanProof.survivingOrphanCount,
          verifiedZeroOrphans: orphanProof.verifiedZeroOrphans,
          sentinelPipeClosed: orphanProof.sentinelPipeClosed,
          containmentLevel: orphanProof.containmentLevel,
          controlEpoch: params.controlEpoch,
          abortedAt: new Date(this.now()).toISOString(),
        };
      }

      run.finalizedByAbort = true;
      this.emitRunEvent(run, {
        type: 'abort_requested',
        dispatchId: run.dispatchId,
        reason: params.reason,
        controlEpoch: params.controlEpoch,
        ts: new Date(this.now()).toISOString(),
      });

      const killResult = await terminateProcessGroup({
        child: run.child,
        pgid: run.pgid,
        isChildClosed: () => run.childClosed,
        fenceToken: run.fenceToken,
        trackedPids: run.trackedDescendantPids,
        sentinelPipe: run.sentinelPipe,
        gracePeriodMs: params.gracePeriodMs,
        hardDeadlineMs: 4_500,
      });

      // Wait briefly for Node to deliver close event if already killed
      if (!run.childClosed) {
        await Promise.race([
          run.closedPromise,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 200);
            t.unref?.();
          }),
        ]);
      }

      // Stop periodic descendant polling ONLY after final abort sweep completes!
      if (run.descendantPollTimer) {
        clearInterval(run.descendantPollTimer);
        run.descendantPollTimer = null;
      }
      if (killResult.orphanProof.sentinelPipeClosed) {
        run.sentinelPipe?.dispose();
      }

      run.lastOrphanProof = killResult.orphanProof;
      if (!run.finished) {
        run.finished = true;
        this.emitRunEvent(run, {
          type: 'exited',
          dispatchId: run.dispatchId,
          status: run.timedOut ? 'timed_out' : 'aborted',
          exitCode: run.exitCode,
          signal: run.exitSignal ?? killResult.signalsSent.at(-1) ?? null,
          durationMs: Math.max(0, this.now() - run.startedAtMs),
          orphanProof: killResult.orphanProof,
          ts: new Date(this.now()).toISOString(),
        });
      }

      return {
        ok: true,
        dispatchId: run.dispatchId,
        nodeId: this.nodeId,
        pgid: run.pgid,
        status: 'aborted',
        signalsSent: killResult.signalsSent,
        killDurationMs: killResult.killDurationMs,
        survivingPids: killResult.orphanProof.survivingPids,
        survivingOrphanCount: killResult.orphanProof.survivingOrphanCount,
        verifiedZeroOrphans: killResult.orphanProof.verifiedZeroOrphans,
        sentinelPipeClosed: killResult.orphanProof.sentinelPipeClosed,
        containmentLevel: killResult.orphanProof.containmentLevel,
        controlEpoch: params.controlEpoch,
        abortedAt: new Date(this.now()).toISOString(),
      };
    })();

    return run.abortPromise;
  }
}
