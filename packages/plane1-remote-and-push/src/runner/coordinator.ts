import { signRunnerRequest } from './hmac';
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
}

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
    return record ? { ...record } : undefined;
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
    const node = this.requireNode(nodeId);

    // 1. Code-level hard plane isolation lock (executed BEFORE any network call!)
    this.assertPlane1DispatchAllowed(node, request.plane ?? 'plane1');

    // 1b. Fail-closed containment policy gate (executed BEFORE any network call!)
    this.assertContainmentPolicyAllowed(node, request.requiredContainmentLevel);

    // 2. Conservative recovery lock: forbid re-dispatching an in-flight / unverifiable / lost dispatchId
    const existing = this.dispatches.get(request.dispatchId);
    if (
      existing &&
      (existing.status === 'running' ||
        existing.status === 'unverifiable' ||
        existing.status === 'lost')
    ) {
      throw new RunnerConservativeRecoveryError(
        request.dispatchId,
        existing.status,
      );
    }

    // 3. Refuse dispatch to nodes already known to be unverifiable or lost
    if (node.status === 'unverifiable' || node.status === 'lost') {
      throw new RunnerNodeUnavailableError(node.nodeId, node.status);
    }

    const payload: RunnerDispatchRequest = {
      ...request,
      plane: 'plane1',
    };
    const rawBody = JSON.stringify(payload);
    const nowIso = new Date(this.now()).toISOString();

    const tracked: TrackedRemoteDispatch = {
      dispatchId: request.dispatchId,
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
    this.dispatches.set(request.dispatchId, tracked);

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
      if (response.status >= 500) {
        tracked.status = 'unverifiable';
        tracked.updatedAt = new Date(this.now()).toISOString();
        tracked.recoveryNote = `Runner returned HTTP ${response.status}; marked unverifiable without retry.`;
      } else {
        // Deterministic 4xx rejection means the worker was definitely NOT spawned
        this.dispatches.delete(request.dispatchId);
      }
      throw error;
    }

    const result = (await response.json()) as RunnerDispatchResponse;
    tracked.pid = result.pid;
    tracked.pgid = result.pgid;
    tracked.startedAt = result.startedAt;
    tracked.updatedAt = new Date(this.now()).toISOString();
    node.lastHeartbeatAt = this.now();
    node.consecutiveFailures = 0;
    node.status = 'healthy';
    return result;
  }

  async *streamEvents(
    nodeId: string,
    dispatchId: string,
    options?: { afterSeq?: number; signal?: AbortSignal },
  ): AsyncGenerator<RunnerEvent> {
    const node = this.requireNode(nodeId);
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
            if (ev.type === 'exited' && tracked) {
              tracked.status = ev.status;
              tracked.lastExitCode = ev.exitCode;
              tracked.lastSignal = ev.signal;
              tracked.updatedAt = ev.ts;
            }
            yield ev;
          }
          boundaryIndex = buffer.indexOf('\n\n');
        }
      }

      const trailing = buffer.trim();
      if (trailing.length > 0) {
        const ev = parseFrame(trailing);
        if (ev) {
          if (ev.type === 'exited' && tracked) {
            tracked.status = ev.status;
            tracked.lastExitCode = ev.exitCode;
            tracked.lastSignal = ev.signal;
            tracked.updatedAt = ev.ts;
          }
          yield ev;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  async abort(
    nodeId: string,
    dispatchId: string,
    request?: RunnerAbortRequest,
  ): Promise<RunnerAbortReceipt> {
    const node = this.requireNode(nodeId);
    const pathWithQuery = `/v1/runner/abort/${encodeURIComponent(dispatchId)}`;
    const rawBody = JSON.stringify(request ?? {});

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
    const tracked = this.dispatches.get(dispatchId);
    if (tracked && receipt.status === 'aborted') {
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
      const tracked = this.dispatches.get(aborted.dispatchId);
      if (tracked) {
        tracked.status = 'aborted';
        tracked.updatedAt = aborted.abortedAt;
      }
    }
    return receipt;
  }
}
