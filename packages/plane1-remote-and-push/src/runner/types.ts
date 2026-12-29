export const ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN =
  'ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN' as const;
export const ERR_RUNNER_AUTH_MISSING_HEADERS =
  'ERR_RUNNER_AUTH_MISSING_HEADERS' as const;
export const ERR_RUNNER_AUTH_TIMESTAMP_SKEW =
  'ERR_RUNNER_AUTH_TIMESTAMP_SKEW' as const;
export const ERR_RUNNER_AUTH_INVALID_SIGNATURE =
  'ERR_RUNNER_AUTH_INVALID_SIGNATURE' as const;
export const ERR_RUNNER_AUTH_NONCE_REPLAY =
  'ERR_RUNNER_AUTH_NONCE_REPLAY' as const;
export const ERR_RUNNER_NODE_NOT_FOUND = 'ERR_RUNNER_NODE_NOT_FOUND' as const;
export const ERR_RUNNER_NODE_UNAVAILABLE =
  'ERR_RUNNER_NODE_UNAVAILABLE' as const;
export const ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH =
  'ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH' as const;
export const ERR_RUNNER_STALE_CONTROL_EPOCH =
  'ERR_RUNNER_STALE_CONTROL_EPOCH' as const;
export const ERR_RUNNER_COMMAND_FORBIDDEN =
  'ERR_RUNNER_COMMAND_FORBIDDEN' as const;
export const ERR_RUNNER_DISPATCH_NOT_FOUND =
  'ERR_RUNNER_DISPATCH_NOT_FOUND' as const;
export const ERR_RUNNER_PAYLOAD_INVALID = 'ERR_RUNNER_PAYLOAD_INVALID' as const;
export const ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION =
  'ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION' as const;
export const ERR_RUNNER_HTTP_ERROR = 'ERR_RUNNER_HTTP_ERROR' as const;

export type RunnerAuthErrorCode =
  | typeof ERR_RUNNER_AUTH_MISSING_HEADERS
  | typeof ERR_RUNNER_AUTH_TIMESTAMP_SKEW
  | typeof ERR_RUNNER_AUTH_INVALID_SIGNATURE
  | typeof ERR_RUNNER_AUTH_NONCE_REPLAY;

export type RunnerNodeRole = 'plane1_mac_runner' | 'plane2_inference';
export type RunnerPlane = 'plane1' | 'plane2';
export type RunnerPlatform = 'darwin' | 'linux' | 'windows';

export type RunnerNodeStatus =
  | 'unknown'
  | 'healthy'
  | 'unverifiable'
  | 'lost'
  | 'quarantined';

export type RunnerDispatchStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'timed_out'
  | 'unverifiable'
  | 'lost';

export class RunnerError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RunnerError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class RunnerPlaneIsolationError extends RunnerError {
  readonly nodeId: string;
  readonly nodeRole: string;
  readonly nodePlane: string;
  readonly requestedPlane: string;

  constructor(params: {
    nodeId: string;
    nodeRole: string;
    nodePlane: string;
    requestedPlane?: string;
    message?: string;
  }) {
    const requestedPlane = params.requestedPlane ?? 'plane1';
    super(
      ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN,
      params.message ??
        `Plane isolation hard lock rejected dispatch to node "${params.nodeId}" (role="${params.nodeRole}", plane="${params.nodePlane}", requestedPlane="${requestedPlane}"). Only role="plane1_mac_runner" on plane="plane1" may execute self-use runner workloads.`,
      403,
      {
        nodeId: params.nodeId,
        nodeRole: params.nodeRole,
        nodePlane: params.nodePlane,
        requestedPlane,
      },
    );
    this.name = 'RunnerPlaneIsolationError';
    this.nodeId = params.nodeId;
    this.nodeRole = params.nodeRole;
    this.nodePlane = params.nodePlane;
    this.requestedPlane = requestedPlane;
  }
}

export class RunnerAuthError extends RunnerError {
  constructor(
    code: RunnerAuthErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(code, message, 401, details);
    this.name = 'RunnerAuthError';
  }
}

export class RunnerConservativeRecoveryError extends RunnerError {
  readonly dispatchId: string;
  readonly currentStatus: RunnerDispatchStatus;

  constructor(dispatchId: string, currentStatus: RunnerDispatchStatus) {
    super(
      ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH,
      `Conservative recovery lock forbids automatic re-dispatch of "${dispatchId}" while status is "${currentStatus}". Operator verification and a new dispatchId are required to prevent dual execution.`,
      409,
      { dispatchId, currentStatus, autoRedispatchForbidden: true },
    );
    this.name = 'RunnerConservativeRecoveryError';
    this.dispatchId = dispatchId;
    this.currentStatus = currentStatus;
  }
}

export class RunnerNodeUnavailableError extends RunnerError {
  readonly nodeId: string;
  readonly nodeStatus: RunnerNodeStatus;

  constructor(nodeId: string, nodeStatus: RunnerNodeStatus, reason?: string) {
    super(
      ERR_RUNNER_NODE_UNAVAILABLE,
      reason ??
        `Runner node "${nodeId}" is unavailable (status="${nodeStatus}"); refusing dispatch.`,
      503,
      { nodeId, nodeStatus },
    );
    this.name = 'RunnerNodeUnavailableError';
    this.nodeId = nodeId;
    this.nodeStatus = nodeStatus;
  }
}

export class RunnerContainmentPolicyError extends RunnerError {
  readonly nodeId: string;
  readonly actualContainmentLevel: RunnerContainmentLevel;
  readonly requiredContainmentLevel: RunnerContainmentLevel;

  constructor(params: {
    nodeId: string;
    actualContainmentLevel: RunnerContainmentLevel;
    requiredContainmentLevel: RunnerContainmentLevel;
    message?: string;
  }) {
    super(
      ERR_RUNNER_CONTAINMENT_POLICY_VIOLATION,
      params.message ??
        `Containment policy fail-closed: node "${params.nodeId}" provides "${params.actualContainmentLevel}", which does not satisfy required "${params.requiredContainmentLevel}".`,
      403,
      {
        nodeId: params.nodeId,
        actualContainmentLevel: params.actualContainmentLevel,
        requiredContainmentLevel: params.requiredContainmentLevel,
      },
    );
    this.name = 'RunnerContainmentPolicyError';
    this.nodeId = params.nodeId;
    this.actualContainmentLevel = params.actualContainmentLevel;
    this.requiredContainmentLevel = params.requiredContainmentLevel;
  }
}

export interface RunnerNodeRegistration {
  nodeId: string;
  label?: string;
  role: RunnerNodeRole;
  plane: RunnerPlane;
  platform: RunnerPlatform;
  endpointUrl: string;
  containmentLevel?: RunnerContainmentLevel;
  maxConcurrentRuns?: number;
  capabilities?: readonly string[];
  metadata?: Readonly<Record<string, string>>;
}

export interface RunnerHealthResponse {
  ok: true;
  protocolVersion: 'v1';
  nodeId: string;
  role: RunnerNodeRole;
  plane: RunnerPlane;
  platform: RunnerPlatform;
  containmentLevel?: RunnerContainmentLevel;
  minControlEpoch: number;
  activeDispatchCount: number;
  activeDispatchIds: string[];
  uptimeMs: number;
  serverTime: string;
}

export interface RunnerNodeState extends RunnerNodeRegistration {
  status: RunnerNodeStatus;
  lastHeartbeatAt: number | null;
  consecutiveFailures: number;
  lastHealth: RunnerHealthResponse | null;
  quarantineReason: string | null;
}

export interface RunnerDispatchRequest {
  dispatchId: string;
  plane?: RunnerPlane;
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  controlEpoch: number;
  timeoutMs?: number;
  gracePeriodMs?: number;
  requiredContainmentLevel?: RunnerContainmentLevel;
}

export interface RunnerDispatchResponse {
  ok: true;
  dispatchId: string;
  nodeId: string;
  plane: 'plane1';
  role: 'plane1_mac_runner';
  pid: number;
  pgid: number;
  controlEpoch: number;
  status: 'running';
  startedAt: string;
  eventsPath: string;
  abortPath: string;
}

export type RunnerContainmentLevel =
  | 'kernel_cgroup_v2'
  | 'posix_pgid_fd_fence';

export interface RunnerOrphanProof {
  pgid: number;
  survivingPids: number[];
  survivingOrphanCount: number;
  verifiedZeroOrphans: boolean;
  sentinelPipeClosed: boolean;
  containmentLevel: RunnerContainmentLevel;
  checkedAt: string;
}

export type RunnerEvent =
  | {
      seq: number;
      type: 'started';
      dispatchId: string;
      pid: number;
      pgid: number;
      controlEpoch: number;
      ts: string;
    }
  | {
      seq: number;
      type: 'stdout';
      dispatchId: string;
      chunk: string;
      ts: string;
    }
  | {
      seq: number;
      type: 'stderr';
      dispatchId: string;
      chunk: string;
      ts: string;
    }
  | {
      seq: number;
      type: 'abort_requested';
      dispatchId: string;
      reason: string;
      controlEpoch: number;
      ts: string;
    }
  | {
      seq: number;
      type: 'exited';
      dispatchId: string;
      status: 'completed' | 'failed' | 'aborted' | 'timed_out';
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      durationMs: number;
      orphanProof?: RunnerOrphanProof;
      ts: string;
    };

export interface RunnerAbortRequest {
  reason?: string;
  controlEpoch?: number;
  gracePeriodMs?: number;
}

export interface RunnerAbortReceipt {
  ok: true;
  dispatchId: string;
  nodeId: string;
  pgid: number;
  status: 'aborted' | 'already_exited';
  signalsSent: Array<'SIGTERM' | 'SIGKILL'>;
  killDurationMs: number;
  survivingPids: number[];
  survivingOrphanCount: number;
  verifiedZeroOrphans: boolean;
  sentinelPipeClosed: boolean;
  containmentLevel: RunnerContainmentLevel;
  controlEpoch: number;
  abortedAt: string;
}

export interface RunnerRevokeRequest {
  controlEpoch: number;
  reason?: string;
  gracePeriodMs?: number;
}

export interface RunnerRevokeReceipt {
  ok: true;
  nodeId: string;
  minControlEpoch: number;
  abortedDispatches: RunnerAbortReceipt[];
  totalSurvivingOrphans: number;
  verifiedZeroOrphans: boolean;
  allSentinelPipesClosed: boolean;
  containmentLevel: RunnerContainmentLevel;
  revokedAt: string;
}

export interface TrackedRemoteDispatch {
  dispatchId: string;
  nodeId: string;
  controlEpoch: number;
  status: RunnerDispatchStatus;
  pid: number | null;
  pgid: number | null;
  startedAt: string;
  updatedAt: string;
  autoRedispatchForbidden: true;
  recoveryNote: string | null;
  lastExitCode: number | null;
  lastSignal: NodeJS.Signals | null;
}
