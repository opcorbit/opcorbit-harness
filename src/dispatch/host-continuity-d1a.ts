import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  HostTopologyContinuitySchema,
  HostTopologyKindSchema,
  type HostTopologyContinuity,
} from '@contracts/specialized-w4';
import { IsoTimestampSchema, TenantIdSchema } from '@contracts/identity';

export type HostTopologyKind = z.infer<typeof HostTopologyKindSchema>;

/**
 * Wave 4 · Slot 3 · D1a (`US-107`):
 * 4-Topology Host Continuity & Honest Offline Verification Engine.
 *
 * Models and deterministically verifies all 4 operational host continuity topologies:
 *   1. `window_closed_daemon_alive` — Mac window closed while local daemon stays alive
 *   2. `laptop_sleep_wake`          — Laptop sleeps (honest offline if sole host) & wakes
 *   3. `subscription_host_sleep`    — Independent service online while BYOS subscription host sleeps
 *   4. `always_on_host_48g`         — Always-on 48g host (+ optional failover / N1X branch)
 *
 * Non-negotiable invariant (Honest Offline Rule):
 * When the sole configured host is offline (or all configured hosts are offline),
 * the engine ALWAYS returns `HOST_OFFLINE_UNAVAILABLE` with `continuityVerified: false`
 * and `succeeded: false` — NEVER fabricates a fake "succeeded" status.
 */

export const HOST_OFFLINE_UNAVAILABLE = 'HOST_OFFLINE_UNAVAILABLE' as const;

export const HostContinuityTopologySchema = z.enum([
  'window_closed_daemon_alive',
  'laptop_sleep_wake',
  'subscription_host_sleep',
  'always_on_host_48g',
]);

export type HostContinuityTopology = z.infer<
  typeof HostContinuityTopologySchema
>;

export const HostServiceWindowModeSchema = z.enum([
  '24x7_always_on',
  'scheduled_window',
  'best_effort_laptop',
]);

export type HostServiceWindowMode = z.infer<typeof HostServiceWindowModeSchema>;

export const HostServiceWindowSchema = z.object({
  timezone: z.string().min(3).max(64),
  opensAtLocal: z.string().regex(/^\d{2}:\d{2}$/),
  closesAtLocal: z.string().regex(/^\d{2}:\d{2}$/),
  mode: HostServiceWindowModeSchema,
  isWithinWindow: z.boolean(),
  lastHeartbeatAt: IsoTimestampSchema.nullable(),
  nextExpectedWakeAt: IsoTimestampSchema.nullable(),
});

export type HostServiceWindow = z.infer<typeof HostServiceWindowSchema>;

export const MacWindowStateSchema = z.enum([
  'open',
  'closed',
  'asleep',
  'offline',
]);

export type MacWindowState = z.infer<typeof MacWindowStateSchema>;

export const DeviceConnectionStateSchema = z.object({
  macWindowState: MacWindowStateSchema,
  daemonAlive: z.boolean(),
  mobileRemoteConnected: z.boolean(),
});

export type DeviceConnectionState = z.infer<typeof DeviceConnectionStateSchema>;

export const ExecutorBranchKindSchema = z.enum([
  'control_service',
  'byok',
  'n1x_vllm',
  'byos_agy',
  'byos_codex',
]);

export type ExecutorBranchKind = z.infer<typeof ExecutorBranchKindSchema>;

export const ExecutorHealthStatusSchema = z.enum([
  'online',
  'sleeping',
  'offline',
  'degraded',
]);

export type ExecutorHealthStatus = z.infer<typeof ExecutorHealthStatusSchema>;

export const ExecutorBranchHealthInputSchema = z.object({
  executorId: z.string().min(2).max(128),
  branchKind: ExecutorBranchKindSchema,
  hostId: z.string().min(2).max(128),
  status: ExecutorHealthStatusSchema,
  lastHeartbeatAt: IsoTimestampSchema.nullable().default(null),
  waitingReason: z.string().min(1).max(240).nullable().optional(),
});

export type ExecutorBranchHealthInput = z.infer<
  typeof ExecutorBranchHealthInputSchema
>;

export interface ExecutorBranchHealth {
  executorId: string;
  branchKind: ExecutorBranchKind;
  hostId: string;
  status: ExecutorHealthStatus;
  lastHeartbeatAt: string | null;
  canServeRequests: boolean;
  waitingReason: string | null;
}

export const HostContinuityStatusSchema = z.enum([
  'CONTINUITY_READY',
  'PARTIAL_EXECUTOR_WAITING',
  'FAILOVER_ACTIVE',
  HOST_OFFLINE_UNAVAILABLE,
]);

export type HostContinuityStatus = z.infer<typeof HostContinuityStatusSchema>;

export const HostServiceHealthSchema = z.enum([
  'online',
  'degraded',
  'sleeping',
  'offline',
]);

export type HostServiceHealth = z.infer<typeof HostServiceHealthSchema>;

export interface HostContinuityCapabilities {
  canReplyFromMobile: boolean;
  canReceiveDeliverable: boolean;
  canReviewOnMobile: boolean;
  canReopenOnMobile: boolean;
  availableExecutorIds: string[];
  waitingExecutorIds: string[];
}

export interface HostContinuityTransition {
  version: number;
  previousStatus: HostContinuityStatus | null;
  nextStatus: HostContinuityStatus;
  reason: string;
  recordedAt: string;
}

export interface HostContinuityRecord {
  continuityId: string;
  tenantId: string;
  version: number;
  topology: HostContinuityTopology;
  contractTopology: HostTopologyKind;
  configuredPrimaryHostId: string;
  activeHostId: string | null;
  failoverHostId: string | null;
  primaryHostOnline: boolean;
  failoverHostOnline: boolean;
  serviceWindow: HostServiceWindow;
  deviceConnection: DeviceConnectionState;
  serviceHealth: HostServiceHealth;
  executors: ExecutorBranchHealth[];
  status: HostContinuityStatus;
  errorCode: typeof HOST_OFFLINE_UNAVAILABLE | null;
  succeeded: boolean;
  continuityVerified: boolean;
  capabilities: HostContinuityCapabilities;
  blockingReasons: string[];
  stateDigestSha256: string;
  contractRecord: HostTopologyContinuity;
  checkedAt: string;
  updatedAt: string;
  transitionHistory: HostContinuityTransition[];
}

export const EvaluateHostContinuityInputSchema = z.object({
  continuityId: z.string().min(4).max(128).optional(),
  tenantId: TenantIdSchema,
  topology: HostContinuityTopologySchema,
  contractTopology: HostTopologyKindSchema.optional(),
  primaryHostId: z.string().min(2).max(128),
  primaryHostOnline: z.boolean(),
  failoverHostId: z.string().min(2).max(128).nullable().optional(),
  failoverHostOnline: z.boolean().optional(),
  serviceWindow: HostServiceWindowSchema,
  deviceConnection: DeviceConnectionStateSchema,
  executors: z.array(ExecutorBranchHealthInputSchema).min(1),
  checkedAt: IsoTimestampSchema.optional(),
  reason: z.string().min(1).max(240).optional(),
});

export type EvaluateHostContinuityInput = z.infer<
  typeof EvaluateHostContinuityInputSchema
>;

export const UpdateHostContinuityInputSchema = z.object({
  topology: HostContinuityTopologySchema.optional(),
  contractTopology: HostTopologyKindSchema.optional(),
  primaryHostOnline: z.boolean().optional(),
  failoverHostId: z.string().min(2).max(128).nullable().optional(),
  failoverHostOnline: z.boolean().optional(),
  serviceWindow: HostServiceWindowSchema.optional(),
  deviceConnection: DeviceConnectionStateSchema.optional(),
  executors: z.array(ExecutorBranchHealthInputSchema).min(1).optional(),
  checkedAt: IsoTimestampSchema.optional(),
  reason: z.string().min(1).max(240).optional(),
});

export type UpdateHostContinuityInput = z.infer<
  typeof UpdateHostContinuityInputSchema
>;

export class HostContinuityError extends Error {
  readonly code:
    | typeof HOST_OFFLINE_UNAVAILABLE
    | 'PRECONDITION_VERSION_MISMATCH'
    | 'INVALID_TOPOLOGY_STATE';
  readonly httpStatus: 409 | 412 | 422 | 503;

  constructor(params: {
    code:
      | typeof HOST_OFFLINE_UNAVAILABLE
      | 'PRECONDITION_VERSION_MISMATCH'
      | 'INVALID_TOPOLOGY_STATE';
    httpStatus: 409 | 412 | 422 | 503;
    message: string;
  }) {
    super(params.message);
    this.name = 'HostContinuityError';
    this.code = params.code;
    this.httpStatus = params.httpStatus;
  }
}

export function mapOperationalTopologyToContract(
  topology: HostContinuityTopology,
  override?: HostTopologyKind,
): HostTopologyKind {
  if (override) {
    return HostTopologyKindSchema.parse(override);
  }
  switch (topology) {
    case 'window_closed_daemon_alive':
      return 'single_mac';
    case 'laptop_sleep_wake':
      return 'mac_ios_remote_https';
    case 'subscription_host_sleep':
      return 'dual_mac_lan';
    case 'always_on_host_48g':
      return 'mac_plus_n1x_lan';
  }
}

function canonicalizeForDigest(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForDigest(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort((a, b) => a.localeCompare(b))) {
    const entry = obj[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeForDigest(entry);
    }
  }
  return sorted;
}

export function computeHostContinuityStateDigest(payload: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeForDigest(payload));
  return createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

function normalizeExecutorHealth(
  executors: ExecutorBranchHealthInput[],
  hostAvailability: {
    primaryHostId: string;
    primaryServiceReachable: boolean;
    failoverHostId: string | null;
    failoverHostOnline: boolean;
    topology: HostContinuityTopology;
  },
): ExecutorBranchHealth[] {
  return executors.map((exec) => {
    let effectiveStatus: ExecutorHealthStatus = exec.status;
    let waitingReason: string | null = exec.waitingReason ?? null;

    const isPrimaryHost = exec.hostId === hostAvailability.primaryHostId;
    const isFailoverHost =
      hostAvailability.failoverHostId !== null &&
      exec.hostId === hostAvailability.failoverHostId;

    // If the underlying host for this executor is offline/asleep, never falsely report it online.
    if (isPrimaryHost && !hostAvailability.primaryServiceReachable) {
      effectiveStatus =
        exec.status === 'sleeping' ? 'sleeping' : 'offline';
      waitingReason =
        waitingReason ??
        `Primary host "${exec.hostId}" is not reachable (${HOST_OFFLINE_UNAVAILABLE})`;
    } else if (isFailoverHost && !hostAvailability.failoverHostOnline) {
      effectiveStatus =
        exec.status === 'sleeping' ? 'sleeping' : 'offline';
      waitingReason =
        waitingReason ??
        `Failover host "${exec.hostId}" is offline`;
    } else if (
      hostAvailability.topology === 'subscription_host_sleep' &&
      (exec.branchKind === 'byos_agy' || exec.branchKind === 'byos_codex') &&
      effectiveStatus !== 'online'
    ) {
      waitingReason =
        waitingReason ??
        `BYOS subscription host "${exec.hostId}" is asleep; branch waiting for host wake`;
    } else if (effectiveStatus !== 'online' && !waitingReason) {
      waitingReason = `Executor "${exec.executorId}" (${exec.branchKind}) is ${effectiveStatus}`;
    }

    const canServeRequests = effectiveStatus === 'online';
    return {
      executorId: exec.executorId,
      branchKind: exec.branchKind,
      hostId: exec.hostId,
      status: effectiveStatus,
      lastHeartbeatAt: exec.lastHeartbeatAt ?? null,
      canServeRequests,
      waitingReason: canServeRequests ? null : waitingReason,
    };
  });
}

/**
 * Pure deterministic evaluator for all 4 host continuity topologies (`US-107` / `D1a`).
 * Enforces the Honest Offline Rule unconditionally: if the sole configured host
 * (or all configured hosts) is offline, returns `HOST_OFFLINE_UNAVAILABLE` with
 * `succeeded: false` and `continuityVerified: false`.
 */
export function evaluateHostContinuity(
  rawInput: EvaluateHostContinuityInput,
  options?: {
    version?: number;
    previousStatus?: HostContinuityStatus | null;
    previousHistory?: HostContinuityTransition[];
  },
): HostContinuityRecord {
  const input = EvaluateHostContinuityInputSchema.parse(rawInput);
  const checkedAt = input.checkedAt ?? new Date().toISOString();
  const continuityId =
    input.continuityId ??
    `hcont_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const version = options?.version ?? 1;
  const failoverHostId = input.failoverHostId ?? null;
  const failoverHostOnline =
    failoverHostId !== null && (input.failoverHostOnline ?? false);
  const contractTopology = mapOperationalTopologyToContract(
    input.topology,
    input.contractTopology,
  );

  // Determine whether the primary host's service daemon is genuinely reachable.
  const primaryAsleep =
    input.deviceConnection.macWindowState === 'asleep' &&
    input.topology === 'laptop_sleep_wake';
  const primaryServiceReachable =
    input.primaryHostOnline &&
    input.deviceConnection.daemonAlive &&
    !primaryAsleep;

  const executors = normalizeExecutorHealth(input.executors, {
    primaryHostId: input.primaryHostId,
    primaryServiceReachable,
    failoverHostId,
    failoverHostOnline,
    topology: input.topology,
  });

  const availableExecutorIds = executors
    .filter((e) => e.canServeRequests)
    .map((e) => e.executorId);
  const waitingExecutorIds = executors
    .filter((e) => !e.canServeRequests)
    .map((e) => e.executorId);

  const hasAnyOnlineHost = primaryServiceReachable || failoverHostOnline;
  const blockingReasons: string[] = [];

  let status: HostContinuityStatus;
  let errorCode: typeof HOST_OFFLINE_UNAVAILABLE | null = null;
  let serviceHealth: HostServiceHealth;
  let activeHostId: string | null;
  let succeeded: boolean;
  let continuityVerified: boolean;
  let canReplyFromMobile: boolean;
  let canReceiveDeliverable: boolean;
  let canReviewOnMobile: boolean;
  let canReopenOnMobile: boolean;

  if (!hasAnyOnlineHost) {
    // HONEST OFFLINE RULE:
    // Sole configured host (or both primary & failover) is offline ->
    // MUST return explicit HOST_OFFLINE_UNAVAILABLE, NEVER fabricate succeeded.
    status = HOST_OFFLINE_UNAVAILABLE;
    errorCode = HOST_OFFLINE_UNAVAILABLE;
    serviceHealth =
      input.deviceConnection.macWindowState === 'asleep'
        ? 'sleeping'
        : 'offline';
    activeHostId = null;
    succeeded = false;
    continuityVerified = false;
    canReplyFromMobile = false;
    canReceiveDeliverable = false;
    canReviewOnMobile = false;
    canReopenOnMobile = false;
    blockingReasons.push(HOST_OFFLINE_UNAVAILABLE);
    if (failoverHostId === null) {
      blockingReasons.push('SOLE_CONFIGURED_HOST_OFFLINE');
    } else {
      blockingReasons.push('PRIMARY_AND_FAILOVER_HOSTS_OFFLINE');
    }
    if (!input.deviceConnection.daemonAlive) {
      blockingReasons.push('HOST_DAEMON_NOT_ALIVE');
    }
    if (input.deviceConnection.macWindowState === 'asleep') {
      blockingReasons.push('LAPTOP_SLEEPING');
    }
  } else if (!primaryServiceReachable && failoverHostOnline && failoverHostId) {
    // Primary host offline, but healthy failover host is active
    activeHostId = failoverHostId;
    const failoverExecutorsOnline = executors.filter(
      (e) => e.hostId === failoverHostId && e.canServeRequests,
    );
    const hasWaitingBranches = waitingExecutorIds.length > 0;
    serviceHealth = hasWaitingBranches ? 'degraded' : 'online';
    status = 'FAILOVER_ACTIVE';
    succeeded = true;
    continuityVerified = true;
    canReplyFromMobile = true;
    canReceiveDeliverable =
      failoverExecutorsOnline.length > 0 || availableExecutorIds.length > 0;
    canReviewOnMobile = true;
    canReopenOnMobile = !hasWaitingBranches && availableExecutorIds.length > 0;
    blockingReasons.push('PRIMARY_HOST_OFFLINE_USING_FAILOVER');
    if (hasWaitingBranches) {
      blockingReasons.push('WAITING_ON_OFFLINE_PRIMARY_EXECUTORS');
    }
  } else {
    // Primary host daemon is reachable
    activeHostId = input.primaryHostId;

    const sleepingSubscriptionExecutors = executors.filter(
      (e) =>
        (e.branchKind === 'byos_agy' || e.branchKind === 'byos_codex') &&
        !e.canServeRequests,
    );
    const nonControlOnlineExecutors = executors.filter(
      (e) => e.branchKind !== 'control_service' && e.canServeRequests,
    );
    const allExecutorsOnline = waitingExecutorIds.length === 0;

    if (
      input.topology === 'subscription_host_sleep' &&
      (sleepingSubscriptionExecutors.length > 0 || !allExecutorsOnline)
    ) {
      // Independent control service online while BYOS subscription host sleeps:
      // Can answer on mobile via independent service, but branches needing sleeping
      // subscription executor explicitly wait.
      status = 'PARTIAL_EXECUTOR_WAITING';
      serviceHealth = 'degraded';
      succeeded = true;
      continuityVerified = true;
      canReplyFromMobile = true;
      canReceiveDeliverable = nonControlOnlineExecutors.length > 0;
      canReviewOnMobile = true;
      canReopenOnMobile = false;
      blockingReasons.push('SUBSCRIPTION_EXECUTOR_SLEEPING');
    } else if (!allExecutorsOnline) {
      status = 'PARTIAL_EXECUTOR_WAITING';
      serviceHealth = 'degraded';
      succeeded = true;
      continuityVerified = true;
      canReplyFromMobile = true;
      canReceiveDeliverable = nonControlOnlineExecutors.length > 0;
      canReviewOnMobile = true;
      canReopenOnMobile = false;
      blockingReasons.push('EXECUTOR_BRANCHES_WAITING');
    } else {
      status = 'CONTINUITY_READY';
      serviceHealth = 'online';
      succeeded = true;
      continuityVerified = true;
      canReplyFromMobile = true;
      canReceiveDeliverable = true;
      canReviewOnMobile = true;
      canReopenOnMobile = true;
    }

    if (!input.serviceWindow.isWithinWindow) {
      blockingReasons.push('OUTSIDE_DECLARED_SERVICE_WINDOW');
    }
  }

  const stateDigestSha256 = computeHostContinuityStateDigest({
    continuityId,
    tenantId: input.tenantId,
    topology: input.topology,
    contractTopology,
    configuredPrimaryHostId: input.primaryHostId,
    activeHostId,
    failoverHostId,
    serviceWindow: input.serviceWindow,
    deviceConnection: input.deviceConnection,
    serviceHealth,
    status,
    errorCode,
    executors,
  });

  // Frozen contract projection (`contracts/specialized-w4.ts`)
  const contractRecord = HostTopologyContinuitySchema.parse({
    continuityId,
    tenantId: input.tenantId,
    topology: contractTopology,
    activeHostId: activeHostId ?? input.primaryHostId,
    failoverHostId,
    stateDigestSha256,
    continuityVerified,
    checkedAt,
  });

  const transition: HostContinuityTransition = {
    version,
    previousStatus: options?.previousStatus ?? null,
    nextStatus: status,
    reason:
      input.reason ??
      (status === HOST_OFFLINE_UNAVAILABLE
        ? 'Sole configured host offline; honest HOST_OFFLINE_UNAVAILABLE recorded'
        : `Topology "${input.topology}" evaluated as ${status}`),
    recordedAt: checkedAt,
  };

  const transitionHistory = structuredClone(options?.previousHistory ?? []);
  transitionHistory.push(transition);

  return {
    continuityId,
    tenantId: input.tenantId,
    version,
    topology: input.topology,
    contractTopology,
    configuredPrimaryHostId: input.primaryHostId,
    activeHostId,
    failoverHostId,
    primaryHostOnline: input.primaryHostOnline,
    failoverHostOnline,
    serviceWindow: input.serviceWindow,
    deviceConnection: input.deviceConnection,
    serviceHealth,
    executors,
    status,
    errorCode,
    succeeded,
    continuityVerified,
    capabilities: {
      canReplyFromMobile,
      canReceiveDeliverable,
      canReviewOnMobile,
      canReopenOnMobile,
      availableExecutorIds,
      waitingExecutorIds,
    },
    blockingReasons,
    stateDigestSha256,
    contractRecord,
    checkedAt,
    updatedAt: checkedAt,
    transitionHistory,
  };
}

/**
 * Asserts that a host continuity record can serve a remote action or recovery run.
 * Throws `HostContinuityError` (`HOST_OFFLINE_UNAVAILABLE`, HTTP 503) when offline.
 */
export function assertHostContinuityAvailable(
  record: HostContinuityRecord,
  options?: { requireExecutorId?: string },
): void {
  if (
    record.status === HOST_OFFLINE_UNAVAILABLE ||
    record.errorCode === HOST_OFFLINE_UNAVAILABLE ||
    !record.continuityVerified
  ) {
    throw new HostContinuityError({
      code: HOST_OFFLINE_UNAVAILABLE,
      httpStatus: 503,
      message: `${HOST_OFFLINE_UNAVAILABLE}: host "${record.configuredPrimaryHostId}" for topology "${record.topology}" is offline; cannot fabricate succeeded status`,
    });
  }

  if (options?.requireExecutorId) {
    const exec = record.executors.find(
      (e) => e.executorId === options.requireExecutorId,
    );
    if (!exec || !exec.canServeRequests) {
      throw new HostContinuityError({
        code: HOST_OFFLINE_UNAVAILABLE,
        httpStatus: 503,
        message: `${HOST_OFFLINE_UNAVAILABLE}: required executor "${options.requireExecutorId}" is unavailable (${exec?.waitingReason ?? 'not found'})`,
      });
    }
  }
}

/**
 * Tenant-scoped, versioned in-memory registry for D1a host continuity state.
 * Supports strict tenant isolation and optimistic concurrency (`expectedVersion`).
 * Public methods return detached snapshots of registry-owned records.
 */
export class HostContinuityRegistry {
  private readonly records = new Map<string, HostContinuityRecord>();
  private readonly tenantVersions = new Map<string, number>();

  private key(tenantId: string, continuityId: string): string {
    return `${tenantId}::${continuityId}`;
  }

  getTenantCollectionVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 0;
  }

  private bumpTenantCollectionVersion(tenantId: string): number {
    const next = this.getTenantCollectionVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  listByTenant(
    tenantId: string,
    topologyFilter?: HostContinuityTopology,
  ): HostContinuityRecord[] {
    const results: HostContinuityRecord[] = [];
    for (const record of this.records.values()) {
      if (record.tenantId !== tenantId) continue;
      if (topologyFilter && record.topology !== topologyFilter) continue;
      results.push(record);
    }
    results.sort((a, b) => a.continuityId.localeCompare(b.continuityId));
    return structuredClone(results);
  }

  getById(tenantId: string, continuityId: string): HostContinuityRecord | null {
    const record = this.records.get(this.key(tenantId, continuityId));
    return record ? structuredClone(record) : null;
  }

  registerOrEvaluate(
    input: EvaluateHostContinuityInput,
    expectedVersion?: number,
  ): HostContinuityRecord {
    const parsed = EvaluateHostContinuityInputSchema.parse(input);
    const existing = parsed.continuityId
      ? this.records.get(this.key(parsed.tenantId, parsed.continuityId))
      : undefined;

    if (expectedVersion !== undefined) {
      const currentVersion = existing
        ? existing.version
        : this.getTenantCollectionVersion(parsed.tenantId);
      if (expectedVersion !== currentVersion) {
        throw new HostContinuityError({
          code: 'PRECONDITION_VERSION_MISMATCH',
          httpStatus: 412,
          message: `If-Match version mismatch: expected "v${currentVersion}", received "v${expectedVersion}"`,
        });
      }
    }

    const nextVersion = existing ? existing.version + 1 : 1;
    const record = evaluateHostContinuity(parsed, {
      version: nextVersion,
      previousStatus: existing?.status ?? null,
      previousHistory: existing?.transitionHistory ?? [],
    });

    this.records.set(this.key(record.tenantId, record.continuityId), record);
    this.bumpTenantCollectionVersion(record.tenantId);
    return structuredClone(record);
  }

  update(
    tenantId: string,
    continuityId: string,
    patch: UpdateHostContinuityInput,
    expectedVersion: number,
  ): HostContinuityRecord | null {
    const existing = this.records.get(this.key(tenantId, continuityId));
    if (!existing) {
      return null;
    }

    if (existing.version !== expectedVersion) {
      throw new HostContinuityError({
        code: 'PRECONDITION_VERSION_MISMATCH',
        httpStatus: 412,
        message: `If-Match version mismatch: expected "v${existing.version}", received "v${expectedVersion}"`,
      });
    }

    const parsedPatch = UpdateHostContinuityInputSchema.parse(patch);
    const merged: EvaluateHostContinuityInput = {
      continuityId: existing.continuityId,
      tenantId: existing.tenantId,
      topology: parsedPatch.topology ?? existing.topology,
      contractTopology:
        parsedPatch.contractTopology ??
        (parsedPatch.topology
          ? mapOperationalTopologyToContract(parsedPatch.topology)
          : existing.contractTopology),
      primaryHostId: existing.configuredPrimaryHostId,
      primaryHostOnline:
        parsedPatch.primaryHostOnline ?? existing.primaryHostOnline,
      failoverHostId:
        parsedPatch.failoverHostId !== undefined
          ? parsedPatch.failoverHostId
          : existing.failoverHostId,
      failoverHostOnline:
        parsedPatch.failoverHostOnline ?? existing.failoverHostOnline,
      serviceWindow: parsedPatch.serviceWindow ?? existing.serviceWindow,
      deviceConnection:
        parsedPatch.deviceConnection ?? existing.deviceConnection,
      executors:
        parsedPatch.executors ??
        existing.executors.map((e) => ({
          executorId: e.executorId,
          branchKind: e.branchKind,
          hostId: e.hostId,
          status: e.status,
          lastHeartbeatAt: e.lastHeartbeatAt,
          waitingReason: e.waitingReason,
        })),
      checkedAt: parsedPatch.checkedAt,
      reason: parsedPatch.reason,
    };

    const updated = evaluateHostContinuity(merged, {
      version: existing.version + 1,
      previousStatus: existing.status,
      previousHistory: existing.transitionHistory,
    });

    this.records.set(this.key(tenantId, continuityId), updated);
    this.bumpTenantCollectionVersion(tenantId);
    return structuredClone(updated);
  }

  reset(): void {
    this.records.clear();
    this.tenantVersions.clear();
  }
}

declare global {
  var __opcorbitHostContinuityRegistry: HostContinuityRegistry | undefined;
}

export function getHostContinuityRegistry(): HostContinuityRegistry {
  if (!globalThis.__opcorbitHostContinuityRegistry) {
    globalThis.__opcorbitHostContinuityRegistry = new HostContinuityRegistry();
  }
  return globalThis.__opcorbitHostContinuityRegistry;
}

export function resetHostContinuityRegistry(): HostContinuityRegistry {
  const registry = new HostContinuityRegistry();
  globalThis.__opcorbitHostContinuityRegistry = registry;
  return registry;
}
