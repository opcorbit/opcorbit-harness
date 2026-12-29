import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join, resolve } from 'node:path';
import { signRunnerRequest } from './hmac';
import {
  DETACHED_JOURNAL_PAGE_SIZE,
  isDetachedRunnerEvent,
  type DetachedJournalPage,
  type DetachedRunnerEvent,
} from './server';
import {
  detectRunnerContainmentLevel,
  meetsContainmentPolicy,
} from './process-group';
import {
  ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION,
  ERR_RUNNER_HTTP_ERROR,
  ERR_RUNNER_NODE_NOT_FOUND,
  ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
  RunnerAuthError,
  RunnerConservativeRecoveryError,
  RunnerContainmentPolicyError,
  RunnerError,
  RunnerNodeUnavailableError,
  RunnerPlaneIsolationError,
  type RunnerAbortReceipt,
  type RunnerAbortRequest,
  type RunnerAuthErrorCode,
  type RunnerContainmentLevel,
  type RunnerDispatchRequest,
  type RunnerDispatchResponse,
  type RunnerEvent,
  type RunnerHealthResponse,
  type RunnerNodeRegistration,
  type RunnerNodeState,
  type RunnerPlane,
  type RunnerRevokeReceipt,
  type RunnerRevokeRequest,
  type TrackedRemoteDispatch,
} from './types';

export interface RemoteRunnerCoordinatorOptions {
  sharedSecret: string;
  keyId?: string;
  unverifiableTimeoutMs?: number;
  lostTimeoutMs?: number;
  maxMissedHeartbeats?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Dedicated directory on a local filesystem, shared by all coordinating instances. */
  dispatchLedgerDir?: string;
}

export type DetachedRunnerRead =
  | { state: 'live' | 'terminal'; events: readonly DetachedRunnerEvent[] }
  | { state: 'unverifiable'; events: readonly []; reason: string };

export interface HeartbeatEvaluationResult {
  unverifiableNodeIds: string[];
  lostNodeIds: string[];
  affectedDispatchIds: string[];
  autoRedispatchedCount: 0;
}

function normalizeEndpointUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid runner endpointUrl "${rawUrl}": only http:// and https:// are allowed.`,
    );
  }
  return parsed.origin;
}

function isAuthErrorCode(code: unknown): code is RunnerAuthErrorCode {
  return (
    code === 'ERR_RUNNER_AUTH_MISSING_HEADERS' ||
    code === 'ERR_RUNNER_AUTH_TIMESTAMP_SKEW' ||
    code === 'ERR_RUNNER_AUTH_INVALID_SIGNATURE' ||
    code === 'ERR_RUNNER_AUTH_NONCE_REPLAY'
  );
}

type DispatchClaim = {
  readonly kind: 'claim';
  readonly nodeId: string;
  readonly originDigest: string;
  readonly controlEpoch: number;
  readonly startedAt: string;
  readonly detachedLeaseExpiresAt?: number;
};
type DispatchExit = Extract<RunnerEvent, { type: 'exited' }>;
type DispatchTerminal =
  | { readonly kind: 'abort'; readonly updatedAt: string }
  | ({
      readonly kind: 'exit';
      readonly updatedAt: string;
    } & Readonly<Pick<DispatchExit, 'status' | 'exitCode' | 'signal'>>);
type DispatchLedgerRecord = DispatchClaim | DispatchTerminal;
type DispatchLedgerState = {
  readonly claim: DispatchClaim;
  readonly terminal?: DispatchTerminal;
};

const ledgerFilename = /^([a-f0-9]{64})\.v1\.(claim|abort|exit)$/;
const ledgerStagingFilename = /^\.pending-[a-f0-9-]{36}$/;
const runnerSignals = new Set([
  ...Object.keys(osConstants.signals),
  'SIGBREAK', 'SIGINFO', 'SIGIOT', 'SIGLOST', 'SIGPOLL', 'SIGPWR', 'SIGSTKFLT', 'SIGUNUSED',
]);

function ledgerDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function isLedgerRecord(value: unknown): value is DispatchLedgerRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  switch (record.kind) {
    case 'claim':
      return typeof record.nodeId === 'string' && record.nodeId.length > 0 &&
        typeof record.originDigest === 'string' && /^[a-f0-9]{64}$/.test(record.originDigest) &&
        typeof record.controlEpoch === 'number' && Number.isInteger(record.controlEpoch) &&
        record.controlEpoch >= 0 && isIsoTimestamp(record.startedAt) &&
        (record.detachedLeaseExpiresAt === undefined ||
          (typeof record.detachedLeaseExpiresAt === 'number' &&
            Number.isSafeInteger(record.detachedLeaseExpiresAt) &&
            record.detachedLeaseExpiresAt > Date.parse(record.startedAt)));
    case 'abort':
      return isIsoTimestamp(record.updatedAt);
    case 'exit':
      return isIsoTimestamp(record.updatedAt) &&
        (record.status === 'completed' || record.status === 'failed' ||
          record.status === 'aborted' || record.status === 'timed_out') &&
        (record.exitCode === null || Number.isInteger(record.exitCode)) &&
        (record.signal === null ||
          (typeof record.signal === 'string' && runnerSignals.has(record.signal)));
    default:
      return false;
  }
}

function isFsError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function ledgerUnavailable(): RunnerError {
  return new RunnerError(ERR_RUNNER_HTTP_ERROR, 'Runner dispatch ledger is unavailable or invalid.', 500);
}

function ledgerStatus(state: DispatchLedgerState): TrackedRemoteDispatch['status'] {
  if (state.terminal?.kind === 'exit') return state.terminal.status;
  return state.terminal ? 'aborted' : 'unverifiable';
}

/**
 * The claim is immutable and outlives every outcome. Abort receipts and SSE exits
 * use separate immutable files so a concurrent receipt cannot replace exit evidence.
 */
class DispatchLedger {
  private readonly directory: string;
  private identity?: { dev: number; ino: number };

  constructor(directory: string) {
    if (!directory.trim()) throw ledgerUnavailable();
    this.directory = resolve(directory);
  }

  get(dispatchId: string): DispatchLedgerState | undefined {
    try {
      this.checkDirectory();
      return this.readState(ledgerDigest(JSON.stringify(dispatchId)));
    } catch {
      throw ledgerUnavailable();
    }
  }

  reserve(dispatchId: string, claim: DispatchClaim): DispatchLedgerState | undefined {
    try {
      this.checkDirectory();
      const key = ledgerDigest(JSON.stringify(dispatchId));
      const existing = this.readState(key);
      if (existing) return existing;
      this.checkIntegrity();
      if (this.publish(key, claim)) return undefined;
      const winner = this.readState(key);
      if (!winner) throw ledgerUnavailable();
      return winner;
    } catch {
      throw ledgerUnavailable();
    }
  }

  confirm(dispatchId: string, terminal: DispatchTerminal): void {
    try {
      const state = this.get(dispatchId);
      if (!state) throw ledgerUnavailable();
      this.publish(ledgerDigest(JSON.stringify(dispatchId)), terminal);
    } catch {
      throw ledgerUnavailable();
    }
  }

  private checkDirectory(): number {
    if (!this.identity) mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.directory);
    const { dev, ino } = info;
    if (!info.isDirectory() || (this.identity &&
        (this.identity.dev !== dev || this.identity.ino !== ino))) throw ledgerUnavailable();
    this.identity ??= { dev, ino };
    return info.mode;
  }

  private checkIntegrity(): void {
    for (const filename of readdirSync(this.directory)) {
      if (ledgerStagingFilename.test(filename)) continue;
      const [, key, kind] = ledgerFilename.exec(filename) ?? [];
      if (!key || (kind !== 'claim' && kind !== 'abort' && kind !== 'exit') ||
          !this.read(key, kind) || (kind !== 'claim' && !this.read(key, 'claim'))) {
        throw ledgerUnavailable();
      }
    }
  }

  private readState(key: string): DispatchLedgerState | undefined {
    // Read confirmations first so a concurrent new claim cannot look orphaned.
    const abort = this.read(key, 'abort');
    const exit = this.read(key, 'exit');
    const claim = this.read(key, 'claim');
    if (claim?.kind === 'claim') {
      const terminal = exit?.kind === 'exit' ? exit : abort?.kind === 'abort' ? abort : undefined;
      return { claim, terminal };
    }
    if (abort || exit) throw ledgerUnavailable();
    return undefined;
  }

  private read(key: string, kind: DispatchLedgerRecord['kind']): DispatchLedgerRecord | undefined {
    const filename = `${key}.v1.${kind}`;
    let fd: number;
    try {
      fd = openSync(join(this.directory, filename),
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (error) {
      if (isFsError(error, 'ENOENT')) return undefined;
      throw error;
    }
    try {
      if (!fstatSync(fd).isFile()) throw ledgerUnavailable();
      const content = readFileSync(fd, 'utf8');
      const checksum = content.slice(0, 64);
      const json = content.slice(65);
      if (content[64] !== '\n' || checksum !== ledgerDigest(`${filename}\n${json}`)) {
        throw ledgerUnavailable();
      }
      const record: unknown = JSON.parse(json);
      if (!isLedgerRecord(record) || record.kind !== kind) throw ledgerUnavailable();
      return record;
    } finally {
      closeSync(fd);
    }
  }

  private publish(key: string, record: DispatchLedgerRecord): boolean {
    if (!isLedgerRecord(record) || (this.checkDirectory() & 0o222) === 0) {
      throw ledgerUnavailable();
    }
    const filename = `${key}.v1.${record.kind}`;
    const json = JSON.stringify(record);
    const pending = join(this.directory, `.pending-${randomUUID()}`);
    const fd = openSync(pending, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, `${ledgerDigest(`${filename}\n${json}`)}\n${json}`, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.checkDirectory();
      try {
        // The destination is created exactly once and readers only see complete records.
        linkSync(pending, join(this.directory, filename));
      } catch (error) {
        if (isFsError(error, 'EEXIST')) {
          if (!this.read(key, record.kind)) throw ledgerUnavailable();
          return false;
        }
        throw error;
      }
      const directoryFd = openSync(this.directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
      try {
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
      return true;
    } finally {
      unlinkSync(pending);
    }
  }
}

/**
 * Tailscale lightweight cross-machine Runner Coordinator (R3-04):
 * - Code-level hard lock forbidding self-use Runner dispatch to `plane2_inference` nodes
 * - Mandatory HMAC-SHA256 + nonce signing on all cross-machine requests
 * - SSE log/exit streaming and <5s remote C01 process-group abort propagation
 * - Conservative heartbeat loss recovery: marks `unverifiable` / `lost`, NEVER auto-re-dispatches
 */
export class RemoteRunnerCoordinator {
  private readonly sharedSecret: string;
  private readonly keyId: string;
  private readonly unverifiableTimeoutMs: number;
  private readonly lostTimeoutMs: number;
  private readonly maxMissedHeartbeats: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly dispatchLedger?: DispatchLedger;

  private readonly nodes = new Map<string, RunnerNodeState>();
  private readonly dispatches = new Map<string, TrackedRemoteDispatch>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: RemoteRunnerCoordinatorOptions) {
    if (!options.sharedSecret || options.sharedSecret.length < 16) {
      throw new Error('RemoteRunnerCoordinator requires sharedSecret (>= 16 chars)');
    }
    this.sharedSecret = options.sharedSecret;
    this.keyId = options.keyId ?? 'default';
    this.unverifiableTimeoutMs = Math.max(
      options.unverifiableTimeoutMs ?? 15_000,
      200,
    );
    this.lostTimeoutMs = Math.max(
      options.lostTimeoutMs ?? 45_000,
      this.unverifiableTimeoutMs + 200,
    );
    this.maxMissedHeartbeats = Math.max(options.maxMissedHeartbeats ?? 2, 1);
    this.requestTimeoutMs = Math.max(options.requestTimeoutMs ?? 10_000, 500);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    if (options.dispatchLedgerDir !== undefined) {
      this.dispatchLedger = new DispatchLedger(options.dispatchLedgerDir);
    }
  }

  registerNode(registration: RunnerNodeRegistration): RunnerNodeState {
    const nodeId = registration.nodeId.trim();
    if (!nodeId) {
      throw new Error('Runner node registration requires a non-empty nodeId');
    }
    const normalizedEndpoint = normalizeEndpointUrl(registration.endpointUrl);
    const state: RunnerNodeState = {
      ...registration,
      nodeId,
      endpointUrl: normalizedEndpoint,
      status: 'unknown',
      lastHeartbeatAt: null,
      consecutiveFailures: 0,
      lastHealth: null,
      quarantineReason: null,
    };
    this.nodes.set(nodeId, state);
    return { ...state };
  }

  unregisterNode(nodeId: string): boolean {
    return this.nodes.delete(nodeId);
  }

  getNode(nodeId: string): RunnerNodeState | undefined {
    const node = this.nodes.get(nodeId);
    return node ? { ...node } : undefined;
  }

  listNodes(): RunnerNodeState[] {
    return Array.from(this.nodes.values(), (node) => ({ ...node }));
  }

  /**
   * Returns strictly Plane 1 Mac runner nodes eligible for self-use worker execution.
   * Plane 2 inference nodes (`role: 'plane2_inference'`) are permanently excluded.
   */
  listEligiblePlane1Nodes(): RunnerNodeState[] {
    return this.listNodes().filter(
      (node) =>
        node.role === 'plane1_mac_runner' &&
        node.plane === 'plane1' &&
        node.status !== 'quarantined',
    );
  }

  getTrackedDispatch(dispatchId: string): TrackedRemoteDispatch | undefined {
    const record = this.dispatches.get(dispatchId);
    const state = this.dispatchLedger?.get(dispatchId);
    if (!state) return record ? { ...record } : undefined;

    const { claim, terminal } = state;
    return {
      dispatchId,
      nodeId: claim.nodeId,
      controlEpoch: claim.controlEpoch,
      autoRedispatchForbidden: true,
      status: terminal ? ledgerStatus(state) : record?.status ?? 'unverifiable',
      startedAt: record?.startedAt ?? claim.startedAt,
      updatedAt: terminal?.updatedAt ?? record?.updatedAt ?? claim.startedAt,
      pid: record?.pid ?? null,
      pgid: record?.pgid ?? null,
      recoveryNote: record?.recoveryNote ?? null,
      lastExitCode: terminal?.kind === 'exit' ? terminal.exitCode : null,
      lastSignal: terminal?.kind === 'exit' ? terminal.signal : null,
    };
  }

  listTrackedDispatches(): TrackedRemoteDispatch[] {
    return Array.from(this.dispatches.values(), (d) => ({ ...d }));
  }

  /**
   * Hard plane-isolation invariant check.
   * Throws `RunnerPlaneIsolationError` (`ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN`) on ANY
   * attempt to schedule self-use workloads onto `plane2_inference` or non-plane1 nodes.
   */
  assertPlane1DispatchAllowed(
    node: RunnerNodeState,
    requestedPlane: RunnerPlane = 'plane1',
  ): void {
    if (
      node.role !== 'plane1_mac_runner' ||
      node.plane !== 'plane1' ||
      requestedPlane !== 'plane1'
    ) {
      throw new RunnerPlaneIsolationError({
        nodeId: node.nodeId,
        nodeRole: node.role,
        nodePlane: node.plane,
        requestedPlane,
      });
    }
    if (node.status === 'quarantined') {
      throw new RunnerPlaneIsolationError({
        nodeId: node.nodeId,
        nodeRole: node.lastHealth?.role ?? node.role,
        nodePlane: node.lastHealth?.plane ?? node.plane,
        requestedPlane,
        message:
          node.quarantineReason ??
          `Node "${node.nodeId}" is quarantined due to plane/role isolation mismatch.`,
      });
    }
    if (
      node.lastHealth &&
      (node.lastHealth.role !== 'plane1_mac_runner' ||
        node.lastHealth.plane !== 'plane1')
    ) {
      throw new RunnerPlaneIsolationError({
        nodeId: node.nodeId,
        nodeRole: node.lastHealth.role,
        nodePlane: node.lastHealth.plane,
        requestedPlane,
      });
    }
  }

  /**
   * Hard containment-policy check (fail-closed BEFORE any network dispatch).
   * Rejects requests requiring `kernel_cgroup_v2` against nodes that only provide
   * `posix_pgid_fd_fence` (or whose containment level is unset / weaker).
   */
  assertContainmentPolicyAllowed(
    node: RunnerNodeState,
    requiredContainmentLevel?: RunnerContainmentLevel,
  ): void {
    if (!requiredContainmentLevel) {
      return;
    }
    const actual: RunnerContainmentLevel =
      node.lastHealth?.containmentLevel ??
      node.containmentLevel ??
      detectRunnerContainmentLevel();
    if (!meetsContainmentPolicy(actual, requiredContainmentLevel)) {
      throw new RunnerContainmentPolicyError({
        nodeId: node.nodeId,
        actualContainmentLevel: actual,
        requiredContainmentLevel,
      });
    }
  }

  private requireNode(nodeId: string): RunnerNodeState {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new RunnerError(
        ERR_RUNNER_NODE_NOT_FOUND,
        `Runner node "${nodeId}" is not registered.`,
        404,
        { nodeId },
      );
    }
    return node;
  }

  private isDispatchOwner(node: RunnerNodeState, state: DispatchLedgerState): boolean {
    return state.claim.nodeId === node.nodeId &&
      state.claim.originDigest === ledgerDigest(node.endpointUrl);
  }

  private checkDispatchOwner(node: RunnerNodeState, dispatchId: string): DispatchLedgerState | undefined {
    const state = this.dispatchLedger?.get(dispatchId);
    if (state && !this.isDispatchOwner(node, state)) {
      throw new RunnerConservativeRecoveryError(dispatchId, ledgerStatus(state));
    }
    return state;
  }

  private markNodeDispatchesDegraded(
    nodeId: string,
    nextStatus: 'unverifiable' | 'lost',
    reason: string,
  ): string[] {
    const affected: string[] = [];
    const ts = new Date(this.now()).toISOString();
    for (const record of this.dispatches.values()) {
      if (record.nodeId !== nodeId) continue;
      if (
        record.status === 'running' ||
        (record.status === 'unverifiable' && nextStatus === 'lost')
      ) {
        record.status = nextStatus;
        record.updatedAt = ts;
        record.recoveryNote = `${reason} (conservative recovery: auto-redispatch forbidden to prevent dual execution)`;
        affected.push(record.dispatchId);
      }
    }
    return affected;
  }

  private async signedRequest(params: {
    node: RunnerNodeState;
    method: 'GET' | 'POST';
    pathWithQuery: string;
    rawBody?: string;
    signal?: AbortSignal;
    accept?: string;
    keepSignalAfterHeaders?: boolean;
  }): Promise<Response> {
    const bodyText = params.rawBody ?? '';
    const authHeaders = signRunnerRequest({
      secret: this.sharedSecret,
      method: params.method,
      pathWithQuery: params.pathWithQuery,
      rawBody: bodyText,
      timestampMs: this.now(),
      keyId: this.keyId,
    });

    const headers: Record<string, string> = {
      ...authHeaders,
      Accept: params.accept ?? 'application/json',
    };
    if (params.method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort(new Error(`Runner request timeout after ${this.requestTimeoutMs}ms`));
    }, this.requestTimeoutMs);
    timeout.unref?.();

    const onExternalAbort = () => controller.abort(params.signal?.reason);
    if (params.signal) {
      if (params.signal.aborted) {
        clearTimeout(timeout);
        controller.abort(params.signal.reason);
      } else {
        params.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      return await this.fetchImpl(`${params.node.endpointUrl}${params.pathWithQuery}`, {
        method: params.method,
        headers,
        body: params.method === 'POST' ? bodyText : undefined,
        signal: controller.signal,
        ...(this.dispatchLedger && { redirect: 'error' }),
      });
    } finally {
      clearTimeout(timeout);
      if (!params.keepSignalAfterHeaders) {
        params.signal?.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private async parseErrorResponse(
    res: Response,
    node: RunnerNodeState,
  ): Promise<RunnerError> {
    let payload: Record<string, unknown> | null = null;
    try {
      const parsed = (await res.json()) as unknown;
      if (typeof parsed === 'object' && parsed !== null) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = null;
    }

    const code =
      typeof payload?.code === 'string' ? payload.code : ERR_RUNNER_HTTP_ERROR;
    const message =
      typeof payload?.message === 'string'
        ? payload.message
        : `Runner node "${node.nodeId}" returned HTTP ${res.status}`;

    if (res.status === 401 && isAuthErrorCode(code)) {
      return new RunnerAuthError(code, message, payload ?? undefined);
    }
    if (res.status === 403 && code === ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN) {
      return new RunnerPlaneIsolationError({
        nodeId: node.nodeId,
        nodeRole: node.role,
        nodePlane: node.plane,
        message,
      });
    }
    if (res.status === 403 && code === ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION) {
      const actual =
        payload?.actualContainmentLevel === 'kernel_cgroup_v2'
          ? 'kernel_cgroup_v2'
          : 'posix_pgid_fd_fence';
      const required =
        payload?.requiredContainmentLevel === 'kernel_cgroup_v2'
          ? 'kernel_cgroup_v2'
          : 'posix_pgid_fd_fence';
      return new RunnerContainmentPolicyError({
        nodeId: node.nodeId,
        actualContainmentLevel: actual,
        requiredContainmentLevel: required,
        message,
      });
    }
    return new RunnerError(code, message, res.status, payload ?? undefined);
  }

  async checkNodeHealth(nodeId: string): Promise<RunnerHealthResponse> {
    const node = this.requireNode(nodeId);
    let response: Response;
    try {
      response = await this.signedRequest({
        node,
        method: 'GET',
        pathWithQuery: '/v1/runner/health',
      });
    } catch (err) {
      node.consecutiveFailures += 1;
      const elapsed =
        node.lastHeartbeatAt !== null ? this.now() - node.lastHeartbeatAt : 0;
      const nextStatus: 'unverifiable' | 'lost' =
        node.consecutiveFailures > this.maxMissedHeartbeats ||
        (node.lastHeartbeatAt !== null && elapsed >= this.lostTimeoutMs)
          ? 'lost'
          : 'unverifiable';
      node.status = nextStatus;
      this.markNodeDispatchesDegraded(
        node.nodeId,
        nextStatus,
        `Health probe failed (${err instanceof Error ? err.message : 'network error'})`,
      );
      throw new RunnerNodeUnavailableError(
        node.nodeId,
        nextStatus,
        `Health probe for node "${node.nodeId}" failed; node marked "${nextStatus}" with zero automatic re-dispatch.`,
      );
    }

    if (!response.ok) {
      if (response.status >= 500) {
        node.consecutiveFailures += 1;
        node.status =
          node.consecutiveFailures > this.maxMissedHeartbeats
            ? 'lost'
            : 'unverifiable';
        this.markNodeDispatchesDegraded(
          node.nodeId,
          node.status,
          `Health probe returned HTTP ${response.status}`,
        );
      }
      throw await this.parseErrorResponse(response, node);
    }

    const health = (await response.json()) as RunnerHealthResponse;
    node.lastHealth = health;
    node.lastHeartbeatAt = this.now();
    node.consecutiveFailures = 0;

    // Detect remote role/plane mismatch (e.g. a Plane 2 inference node masquerading under a Plane 1 registration)
    if (
      node.role === 'plane1_mac_runner' &&
      (health.role !== 'plane1_mac_runner' || health.plane !== 'plane1')
    ) {
      node.status = 'quarantined';
      node.quarantineReason = `Node "${node.nodeId}" reported role="${health.role}", plane="${health.plane}" which violates Plane 1 isolation.`;
      throw new RunnerPlaneIsolationError({
        nodeId: node.nodeId,
        nodeRole: health.role,
        nodePlane: health.plane,
        message: node.quarantineReason,
      });
    }

    node.status = 'healthy';
    return health;
  }

  /**
   * Evaluates heartbeat deadlines across all registered nodes.
   * Marks stale nodes and their in-flight dispatches as `unverifiable` or `lost`.
   * STRICTLY NEVER performs automatic re-dispatch (`autoRedispatchedCount === 0`).
   */
  evaluateHeartbeats(): HeartbeatEvaluationResult {
    const nowMs = this.now();
    const unverifiableNodeIds: string[] = [];
    const lostNodeIds: string[] = [];
    const affectedDispatchIds: string[] = [];

    for (const node of this.nodes.values()) {
      if (node.status === 'quarantined' || node.lastHeartbeatAt === null) {
        continue;
      }
      const elapsed = nowMs - node.lastHeartbeatAt;
      if (elapsed >= this.lostTimeoutMs) {
        node.status = 'lost';
        lostNodeIds.push(node.nodeId);
        affectedDispatchIds.push(
          ...this.markNodeDispatchesDegraded(
            node.nodeId,
            'lost',
            `Heartbeat lost after ${elapsed}ms`,
          ),
        );
      } else if (elapsed >= this.unverifiableTimeoutMs) {
        node.status = 'unverifiable';
        unverifiableNodeIds.push(node.nodeId);
        affectedDispatchIds.push(
          ...this.markNodeDispatchesDegraded(
            node.nodeId,
            'unverifiable',
            `Heartbeat timed out after ${elapsed}ms`,
          ),
        );
      }
    }

    return {
      unverifiableNodeIds,
      lostNodeIds,
      affectedDispatchIds,
      autoRedispatchedCount: 0,
    };
  }

  startHeartbeatMonitor(intervalMs: number): void {
    this.stopHeartbeatMonitor();
    const effectiveMs = Math.max(intervalMs, 100);
    this.heartbeatTimer = setInterval(() => {
      this.evaluateHeartbeats();
    }, effectiveMs);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeatMonitor(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async dispatch(
    nodeId: string,
    request: RunnerDispatchRequest,
  ): Promise<RunnerDispatchResponse> {
    return this.dispatchOnce(nodeId, request);
  }

  async dispatchDetached(
    nodeId: string,
    request: RunnerDispatchRequest,
    leaseExpiresAt: number,
    originalEndpointUrl: string,
    onAcknowledged?: (receipt: RunnerDispatchResponse) => void,
  ): Promise<RunnerDispatchResponse> {
    if (!this.dispatchLedger || !Number.isSafeInteger(leaseExpiresAt) || leaseExpiresAt <= this.now() ||
        this.nodes.get(nodeId)?.endpointUrl !== normalizeEndpointUrl(originalEndpointUrl)) {
      throw new RunnerConservativeRecoveryError(request.dispatchId, 'unverifiable');
    }
    const receipt = await this.dispatchOnce(nodeId, request, leaseExpiresAt);
    onAcknowledged?.(receipt);
    return receipt;
  }

  private async dispatchOnce(
    nodeId: string,
    request: RunnerDispatchRequest,
    detachedLeaseExpiresAt?: number,
  ): Promise<RunnerDispatchResponse> {
    const { dispatchId } = request;
    // A tracked ID belongs to its original attempt, including after it exits.
    const existing = this.getTrackedDispatch(dispatchId);
    if (existing) {
      throw new RunnerConservativeRecoveryError(dispatchId, existing.status);
    }

    const node = this.requireNode(nodeId);
    this.assertPlane1DispatchAllowed(node, request.plane ?? 'plane1');
    this.assertContainmentPolicyAllowed(node, request.requiredContainmentLevel);

    if (node.status === 'unverifiable' || node.status === 'lost') {
      throw new RunnerNodeUnavailableError(node.nodeId, node.status);
    }

    const payload = {
      ...request,
      plane: 'plane1',
      detachedLeaseExpiresAt,
      detachedNodeId: detachedLeaseExpiresAt === undefined ? undefined : node.nodeId,
    };
    const rawBody = JSON.stringify(payload);
    const nowIso = new Date(this.now()).toISOString();

    const tracked: TrackedRemoteDispatch = {
      dispatchId,
      nodeId: node.nodeId,
      controlEpoch: request.controlEpoch,
      status: 'running',
      pid: null,
      pgid: null,
      startedAt: nowIso,
      updatedAt: nowIso,
      autoRedispatchForbidden: true,
      recoveryNote: null,
      lastExitCode: null,
      lastSignal: null,
    };
    const winner = this.dispatchLedger?.reserve(dispatchId, {
      kind: 'claim',
      nodeId: node.nodeId,
      originDigest: ledgerDigest(node.endpointUrl),
      controlEpoch: request.controlEpoch,
      startedAt: nowIso,
      detachedLeaseExpiresAt,
    });
    if (winner) throw new RunnerConservativeRecoveryError(dispatchId, ledgerStatus(winner));

    // Reserve before the first await so concurrent dispatch calls cannot reuse the ID.
    this.dispatches.set(dispatchId, tracked);

    let response: Response;
    try {
      response = await this.signedRequest({
        node,
        method: 'POST',
        pathWithQuery: '/v1/runner/dispatch',
        rawBody,
      });
    } catch (err) {
      // Transport drop during dispatch has ambiguous execution outcome:
      // mark `unverifiable` and strictly forbid blind automatic retry!
      tracked.status = 'unverifiable';
      tracked.updatedAt = new Date(this.now()).toISOString();
      tracked.recoveryNote = `Dispatch transport failed ambiguously (${err instanceof Error ? err.message : 'network error'}); marked unverifiable with no auto-redispatch.`;
      node.consecutiveFailures += 1;
      node.status = 'unverifiable';
      throw new RunnerNodeUnavailableError(
        node.nodeId,
        'unverifiable',
        tracked.recoveryNote,
      );
    }

    if (!response.ok) {
      const error = await this.parseErrorResponse(response, node);
      if (this.dispatchLedger || response.status >= 500) {
        tracked.status = 'unverifiable';
        tracked.updatedAt = new Date(this.now()).toISOString();
        tracked.recoveryNote = `Runner returned HTTP ${response.status}; marked unverifiable without retry.`;
      } else {
        // Deterministic 4xx rejection means the worker was definitely NOT spawned
        this.dispatches.delete(dispatchId);
      }
      throw error;
    }

    let result: RunnerDispatchResponse;
    try {
      result = (await response.json()) as RunnerDispatchResponse;
      if (this.dispatchLedger && (
        result?.ok !== true || result.dispatchId !== dispatchId || result.nodeId !== node.nodeId ||
        result.controlEpoch !== request.controlEpoch || result.status !== 'running' ||
        result.plane !== 'plane1' || result.role !== 'plane1_mac_runner' ||
        !Number.isInteger(result.pid) || result.pid <= 0 ||
        !Number.isInteger(result.pgid) || result.pgid <= 0 || !isIsoTimestamp(result.startedAt)
      )) {
        throw new RunnerError(ERR_RUNNER_HTTP_ERROR, 'Runner returned an invalid dispatch acknowledgement.', 502);
      }
    } catch (error) {
      if (this.dispatchLedger) {
        tracked.status = 'unverifiable';
        tracked.updatedAt = new Date(this.now()).toISOString();
      }
      throw error;
    }
    tracked.pid = result.pid;
    tracked.pgid = result.pgid;
    tracked.startedAt = result.startedAt;
    tracked.updatedAt = new Date(this.now()).toISOString();
    node.lastHeartbeatAt = this.now();
    node.consecutiveFailures = 0;
    node.status = 'healthy';
    return result;
  }

  /** Only the persisted owner may supply new evidence for this operation. */
  async readDetached(nodeId: string, dispatchId: string, afterSeq: number): Promise<DetachedRunnerRead> {
    const unverified = (reason: string): DetachedRunnerRead =>
      ({ state: 'unverifiable', events: [], reason });
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return unverified('invalid_cursor');
    try {
      const claim = this.dispatchLedger?.get(dispatchId)?.claim;
      if (!claim || claim.nodeId !== nodeId || claim.detachedLeaseExpiresAt === undefined) {
        return unverified('original_claim_unavailable');
      }
      const leaseExpiresAt = claim.detachedLeaseExpiresAt;
      if (this.now() >= leaseExpiresAt) return unverified('lease_expired');
      const node = this.nodes.get(nodeId);
      if (!node || node.status === 'lost' || node.status === 'quarantined') {
        return unverified('original_node_unavailable');
      }
      if (claim.originDigest !== ledgerDigest(node.endpointUrl)) return unverified('original_address_mismatch');

      const query = new URLSearchParams({ nodeId, afterSeq: String(afterSeq) });
      const response = await this.signedRequest({
        node, method: 'GET',
        pathWithQuery: `/v1/runner/detached/${encodeURIComponent(dispatchId)}?${query}`,
        signal: AbortSignal.timeout(this.requestTimeoutMs), keepSignalAfterHeaders: true,
      });
      if (!response.ok) return unverified('original_journal_unavailable');
      const page = (await response.json()) as Partial<DetachedJournalPage> | null;
      if (this.now() >= leaseExpiresAt) return unverified('lease_expired');
      const current = this.nodes.get(nodeId);
      if (current !== node || current.status === 'lost' || current.status === 'quarantined') return unverified('original_node_unavailable');

      if (!page || page.nodeId !== nodeId || page.dispatchId !== dispatchId ||
          page.controlEpoch !== claim.controlEpoch || page.leaseExpiresAt !== leaseExpiresAt ||
          page.afterSeq !== afterSeq || typeof page.head !== 'number' || !Number.isSafeInteger(page.head) ||
          page.head < afterSeq || (page.state !== 'live' && page.state !== 'terminal') ||
          typeof page.terminalSeq !== 'number' || !Number.isSafeInteger(page.terminalSeq) ||
          (page.state === 'terminal' ? page.terminalSeq < 3 || page.terminalSeq > page.head : page.terminalSeq !== 0) ||
          !Array.isArray(page.events) || page.events.length !== Math.min(page.head - afterSeq, DETACHED_JOURNAL_PAGE_SIZE)) {
        return unverified('unverified_journal');
      }

      const end = afterSeq + page.events.length;
      const terminal = page.terminalSeq > 0 && end >= page.terminalSeq;
      for (const [index, event] of page.events.entries()) {
        if (!isDetachedRunnerEvent(event) || event.dispatchId !== dispatchId ||
            event.seq !== afterSeq + index + 1 ||
            (event.seq === 1) !== (event.type === 'started') ||
            (event.type === 'taken_over' && event.seq !== 2) ||
            (event.seq === 2 && event.type !== 'taken_over' && event.type !== 'abort_requested') ||
            (event.type === 'started' && event.controlEpoch !== claim.controlEpoch) ||
            (event.type === 'exited') !== (event.seq === page.terminalSeq) ||
            (terminal && event.seq > page.terminalSeq && event.type !== 'stdout' && event.type !== 'stderr')) {
          return unverified('journal_sequence_gap');
        }
      }

      return { state: terminal ? 'terminal' : 'live', events: page.events };
    } catch {
      return unverified('original_journal_unavailable');
    }
  }

  async *streamEvents(
    nodeId: string,
    dispatchId: string,
    options?: { afterSeq?: number; signal?: AbortSignal },
  ): AsyncGenerator<RunnerEvent> {
    const node = this.requireNode(nodeId);
    const state = this.checkDispatchOwner(node, dispatchId);
    const query =
      typeof options?.afterSeq === 'number' && options.afterSeq > 0
        ? `?afterSeq=${Math.floor(options.afterSeq)}`
        : '';
    const pathWithQuery = `/v1/runner/events/${encodeURIComponent(dispatchId)}${query}`;

    const response = await this.signedRequest({
      node,
      method: 'GET',
      pathWithQuery,
      accept: 'text/event-stream',
      signal: options?.signal,
      keepSignalAfterHeaders: true,
    });

    if (!response.ok) {
      throw await this.parseErrorResponse(response, node);
    }

    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const tracked = this.dispatches.get(dispatchId);
    const observeExit = (event: DispatchExit): void => {
      if (state) {
        if (event.dispatchId !== dispatchId) throw ledgerUnavailable();
        this.dispatchLedger?.confirm(dispatchId, {
          kind: 'exit',
          status: event.status,
          exitCode: event.exitCode,
          signal: event.signal,
          updatedAt: event.ts,
        });
      }
      if (tracked) {
        tracked.status = event.status;
        tracked.lastExitCode = event.exitCode;
        tracked.lastSignal = event.signal;
        tracked.updatedAt = event.ts;
      }
    };

    const parseFrame = (rawFrame: string): RunnerEvent | null => {
      const dataLines: string[] = [];
      for (const line of rawFrame.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return null;
      return JSON.parse(dataLines.join('\n')) as RunnerEvent;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundaryIndex = buffer.indexOf('\n\n');
        while (boundaryIndex !== -1) {
          const rawFrame = buffer.slice(0, boundaryIndex);
          buffer = buffer.slice(boundaryIndex + 2);
          const ev = parseFrame(rawFrame);
          if (ev) {
            if (ev.type === 'exited') observeExit(ev);
            yield ev;
          }
          boundaryIndex = buffer.indexOf('\n\n');
        }
      }

      const trailing = buffer.trim();
      if (trailing.length > 0) {
        const ev = parseFrame(trailing);
        if (ev) {
          if (ev.type === 'exited') observeExit(ev);
          yield ev;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private hasVerifiedStop(receipt: RunnerAbortReceipt): boolean {
    return receipt.ok === true && receipt.status === 'aborted' && receipt.verifiedZeroOrphans === true &&
      receipt.sentinelPipeClosed === true && receipt.survivingOrphanCount === 0 &&
      Array.isArray(receipt.survivingPids) && receipt.survivingPids.length === 0;
  }

  /** P-ctrl path. A stop that wins before dispatch also reserves the operation permanently. */
  async abortDetached(
    nodeId: string,
    dispatchId: string,
    leaseExpiresAt: number,
    originalEndpointUrl: string,
    request: RunnerAbortRequest & { controlEpoch: number },
  ): Promise<RunnerAbortReceipt> {
    const node = this.requireNode(nodeId);
    const ledger = this.dispatchLedger;
    if (!ledger || node.endpointUrl !== normalizeEndpointUrl(originalEndpointUrl) ||
        !Number.isSafeInteger(leaseExpiresAt) || !Number.isSafeInteger(request.controlEpoch) ||
        request.controlEpoch < 0) throw new RunnerConservativeRecoveryError(dispatchId, 'unverifiable');

    const existing = ledger.get(dispatchId);
    if (!existing && this.now() >= leaseExpiresAt) throw new RunnerConservativeRecoveryError(dispatchId, 'unverifiable');
    const claim = (existing ?? ledger.reserve(dispatchId, {
      kind: 'claim', nodeId, originDigest: ledgerDigest(node.endpointUrl),
      controlEpoch: request.controlEpoch, startedAt: new Date(this.now()).toISOString(),
      detachedLeaseExpiresAt: leaseExpiresAt,
    }))?.claim;
    if (claim && (claim.nodeId !== nodeId || claim.originDigest !== ledgerDigest(node.endpointUrl) ||
        claim.detachedLeaseExpiresAt !== leaseExpiresAt || request.controlEpoch < claim.controlEpoch)) {
      throw new RunnerConservativeRecoveryError(dispatchId, 'unverifiable');
    }
    return this.abort(nodeId, dispatchId, request);
  }

  async abort(
    nodeId: string,
    dispatchId: string,
    request?: RunnerAbortRequest,
  ): Promise<RunnerAbortReceipt> {
    const node = this.requireNode(nodeId);
    const state = this.checkDispatchOwner(node, dispatchId);
    const pathWithQuery = `/v1/runner/abort/${encodeURIComponent(dispatchId)}`;
    const rawBody = JSON.stringify(state?.claim.detachedLeaseExpiresAt === undefined ? request ?? {} : {
      ...request,
      controlEpoch: request?.controlEpoch ?? state.claim.controlEpoch,
      detachedStopNodeId: node.nodeId,
    });

    const response = await this.signedRequest({
      node,
      method: 'POST',
      pathWithQuery,
      rawBody,
    });

    if (!response.ok) {
      throw await this.parseErrorResponse(response, node);
    }

    const receipt = (await response.json()) as RunnerAbortReceipt;
    const proved = state?.claim.detachedLeaseExpiresAt !== undefined
      ? this.hasVerifiedStop(receipt) : receipt.status === 'aborted';
    if (state && proved) {
      if (receipt.dispatchId !== dispatchId || receipt.nodeId !== node.nodeId) throw ledgerUnavailable();
      this.dispatchLedger?.confirm(dispatchId, { kind: 'abort', updatedAt: receipt.abortedAt });
    }
    const tracked = this.dispatches.get(dispatchId);
    if (tracked && proved) {
      tracked.status = 'aborted';
      tracked.updatedAt = receipt.abortedAt;
    }
    return receipt;
  }

  async revokeNodeByControlEpoch(
    nodeId: string,
    request: RunnerRevokeRequest,
  ): Promise<RunnerRevokeReceipt> {
    const node = this.requireNode(nodeId);
    const rawBody = JSON.stringify(request);

    const response = await this.signedRequest({
      node,
      method: 'POST',
      pathWithQuery: '/v1/runner/revoke',
      rawBody,
    });

    if (!response.ok) {
      throw await this.parseErrorResponse(response, node);
    }

    const receipt = (await response.json()) as RunnerRevokeReceipt;
    for (const aborted of receipt.abortedDispatches) {
      const state = this.dispatchLedger?.get(aborted.dispatchId);
      if (state) {
        if (!this.isDispatchOwner(node, state)) continue;
        if (receipt.nodeId !== node.nodeId || aborted.nodeId !== node.nodeId) throw ledgerUnavailable();
        if (aborted.status !== 'aborted' ||
            (state.claim.detachedLeaseExpiresAt !== undefined && !this.hasVerifiedStop(aborted))) continue;
        this.dispatchLedger?.confirm(aborted.dispatchId, { kind: 'abort', updatedAt: aborted.abortedAt });
      }
      const tracked = this.dispatches.get(aborted.dispatchId);
      if (tracked) {
        tracked.status = 'aborted';
        tracked.updatedAt = aborted.abortedAt;
      }
    }
    return receipt;
  }
}
