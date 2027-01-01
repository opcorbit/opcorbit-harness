/**
 * C01 + Round 2 Patch-1: Partitioned SharedArrayBuffer / Atomics Epoch Memory
 *
 * 8-byte aligned layout:
 * - Int32[0] (bytes 0..3):  Global monotonic control epoch
 * - Int32[1] (bytes 4..7):  Control-plane health flag (0=init, 1=ok, 2=stopping, 3=faulted)
 * - BigInt64[0] @ byte 8 (bytes 8..15, Int32 slots 2..3): 64-bit heartbeat timestamp (epoch ms)
 * - Int32[4 .. 4 + bucketCount - 1] (bytes 16..): Deterministic FNV-1a hashed partition buckets
 *   keyed by "<tenantId>:<opportunityId>" and wildcard "<tenantId>:*"
 *
 * Hot-path invariant:
 * `assertNotRevokedSync` performs ZERO heap allocations on the allow path,
 * reading strictly via `Atomics.load`, and fails closed immediately on revocation,
 * control-plane unhealthiness, or heartbeat expiry.
 */

export const GLOBAL_EPOCH_SLOT = 0 as const;
export const HEALTH_FLAG_SLOT = 1 as const;
export const HEARTBEAT_BYTE_OFFSET = 8 as const;
export const PARTITION_SLOTS_START = 4 as const;
export const DEFAULT_PARTITION_BUCKET_COUNT = 65536 as const;
export const DEFAULT_MAX_HEARTBEAT_AGE_MS = 500 as const;

export const CONTROL_HEALTH_UNINITIALIZED = 0 as const;
export const CONTROL_HEALTH_OK = 1 as const;
export const CONTROL_HEALTH_SHUTTING_DOWN = 2 as const;
export const CONTROL_HEALTH_FAULTED = 3 as const;

export type ControlHealthState =
  | typeof CONTROL_HEALTH_UNINITIALIZED
  | typeof CONTROL_HEALTH_OK
  | typeof CONTROL_HEALTH_SHUTTING_DOWN
  | typeof CONTROL_HEALTH_FAULTED;

export type ControlRevocationErrorCode =
  | 'REVOKED'
  | 'HEARTBEAT_EXPIRED_FAIL_CLOSED'
  | 'CONTROL_PLANE_UNHEALTHY';

export class ControlRevocationError extends Error {
  readonly code: ControlRevocationErrorCode;
  readonly partitionKey: string;
  readonly expectedEpoch: number;
  readonly observedEpoch: number;
  readonly heartbeatAgeMs: number;
  readonly status = 409 as const;

  constructor(
    code: ControlRevocationErrorCode,
    message: string,
    details: {
      partitionKey: string;
      expectedEpoch: number;
      observedEpoch: number;
      heartbeatAgeMs: number;
    },
  ) {
    super(message);
    this.name = 'ControlRevocationError';
    this.code = code;
    this.partitionKey = details.partitionKey;
    this.expectedEpoch = details.expectedEpoch;
    this.observedEpoch = details.observedEpoch;
    this.heartbeatAgeMs = details.heartbeatAgeMs;
  }
}

export interface ControlEpochMemoryView {
  readonly buffer: SharedArrayBuffer;
  readonly int32: Int32Array;
  readonly heartbeat64: BigInt64Array;
  readonly bucketCount: number;
}

const FNV1A_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_PRIME = 0x01000193;
const COLON_CHAR_CODE = 58; // ':'
const ASTERISK_CHAR_CODE = 42; // '*'
const MAX_CONTROL_EPOCH = 0x7fffffff;

function assertValidEpoch(epoch: number): void {
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > MAX_CONTROL_EPOCH) {
    throw new RangeError('Epoch must be a non-negative signed 32-bit integer');
  }
}

/**
 * Canonical C01 epoch unit conversion (Codex P1-03):
 * - External/HTTP public controlEpoch starts at 1 (unrevoked) and increments 1 -> 2 -> 3 ...
 * - Internal SharedArrayBuffer bucket & `control_epochs.epoch_value` start at 0 (unrevoked)
 *   and append 1, 2, ... on each revocation.
 */
export function publicEpochToInternalBucket(publicEpoch: number): number {
  if (!Number.isFinite(publicEpoch)) return 0;
  return Math.max(0, Math.trunc(publicEpoch) - 1);
}

export function internalBucketToPublicEpoch(internalBucket: number): number {
  if (!Number.isFinite(internalBucket)) return 1;
  return Math.max(1, Math.trunc(internalBucket) + 1);
}

/**
 * Allocates a new 8-byte aligned SharedArrayBuffer and returns a typed view.
 */
export function createControlEpochMemory(
  bucketCount: number = DEFAULT_PARTITION_BUCKET_COUNT,
  initialEpoch = 1,
): ControlEpochMemoryView {
  if (!Number.isInteger(bucketCount) || bucketCount < 16) {
    throw new RangeError('bucketCount must be an integer >= 16');
  }
  assertValidEpoch(initialEpoch);
  const totalInt32Slots = PARTITION_SLOTS_START + bucketCount;
  // Round up to 8-byte alignment
  const byteLength = Math.ceil((totalInt32Slots * 4) / 8) * 8;
  const buffer = new SharedArrayBuffer(byteLength);
  const view = attachControlEpochMemory(buffer, bucketCount);
  Atomics.store(view.int32, GLOBAL_EPOCH_SLOT, initialEpoch);
  Atomics.store(view.int32, HEALTH_FLAG_SLOT, CONTROL_HEALTH_UNINITIALIZED);
  Atomics.store(view.heartbeat64, 0, 0n);
  return view;
}

/**
 * Attaches typed Atomics views onto an existing SharedArrayBuffer (used by both
 * main thread and dedicated worker_threads control plane).
 */
export function attachControlEpochMemory(
  buffer: SharedArrayBuffer,
  bucketCount: number = DEFAULT_PARTITION_BUCKET_COUNT,
): ControlEpochMemoryView {
  const minBytes = (PARTITION_SLOTS_START + bucketCount) * 4;
  if (buffer.byteLength < minBytes) {
    throw new RangeError(
      `SharedArrayBuffer too small: expected at least ${minBytes} bytes, got ${buffer.byteLength}`,
    );
  }
  const int32 = new Int32Array(buffer);
  const heartbeat64 = new BigInt64Array(buffer, HEARTBEAT_BYTE_OFFSET, 1);
  return {
    buffer,
    int32,
    heartbeat64,
    bucketCount,
  };
}

/**
 * Zero-allocation deterministic FNV-1a 32-bit hash mapped into [0, bucketCount).
 */
export function hashPartitionBucket(
  partitionKey: string,
  bucketCount: number,
): number {
  let hash = FNV1A_OFFSET_BASIS;
  const len = partitionKey.length;
  for (let i = 0; i < len; i++) {
    hash ^= partitionKey.charCodeAt(i);
    hash = Math.imul(hash, FNV1A_PRIME);
  }
  return (hash >>> 0) % bucketCount;
}

/**
 * Zero-allocation deterministic FNV-1a hash of "<tenantId>:*" derived directly
 * from "<tenantId>:<opportunityId>" without creating any substring.
 */
export function hashTenantWildcardBucket(
  partitionKey: string,
  bucketCount: number,
): number {
  let hash = FNV1A_OFFSET_BASIS;
  const len = partitionKey.length;
  let i = 0;
  for (; i < len; i++) {
    const ch = partitionKey.charCodeAt(i);
    if (ch === COLON_CHAR_CODE) {
      break;
    }
    hash ^= ch;
    hash = Math.imul(hash, FNV1A_PRIME);
  }
  // Feed ":*" directly
  hash ^= COLON_CHAR_CODE;
  hash = Math.imul(hash, FNV1A_PRIME);
  hash ^= ASTERISK_CHAR_CODE;
  hash = Math.imul(hash, FNV1A_PRIME);
  return (hash >>> 0) % bucketCount;
}

/**
 * Collision-safe monotonic atomic bump of a single Int32 slot:
 * sets slot = max(current + 1, minTargetEpoch) using lock-free CAS.
 */
function monotonicBumpSlot(
  int32: Int32Array,
  slotIndex: number,
  minTargetEpoch: number,
): number {
  for (;;) {
    const current = Atomics.load(int32, slotIndex);
    if (current === MAX_CONTROL_EPOCH) {
      Atomics.store(int32, HEALTH_FLAG_SLOT, CONTROL_HEALTH_FAULTED);
      throw new RangeError('Control epoch exhausted');
    }
    const next = Math.max(current + 1, minTargetEpoch);
    const prev = Atomics.compareExchange(int32, slotIndex, current, next);
    if (prev === current) {
      return next;
    }
  }
}

/**
 * Collision-safe monotonic raise (used during startup replay from PG):
 * sets slot = max(current, targetEpoch) without bumping if already >= targetEpoch.
 */
export function raisePartitionEpochAtomic(
  view: ControlEpochMemoryView,
  partitionKey: string,
  targetEpoch: number,
): number {
  const bucket = hashPartitionBucket(partitionKey, view.bucketCount);
  const slotIndex = PARTITION_SLOTS_START + bucket;
  assertValidEpoch(targetEpoch);
  for (;;) {
    const current = Atomics.load(view.int32, slotIndex);
    if (current >= targetEpoch) {
      return current;
    }
    const prev = Atomics.compareExchange(
      view.int32,
      slotIndex,
      current,
      targetEpoch,
    );
    if (prev === current) {
      break;
    }
  }
  // Also raise global epoch watermark
  for (;;) {
    const currentGlobal = Atomics.load(view.int32, GLOBAL_EPOCH_SLOT);
    if (currentGlobal >= targetEpoch) {
      break;
    }
    const prev = Atomics.compareExchange(
      view.int32,
      GLOBAL_EPOCH_SLOT,
      currentGlobal,
      targetEpoch,
    );
    if (prev === currentGlobal) {
      break;
    }
  }
  return targetEpoch;
}

/**
 * Atomically publishes a revocation for `partitionKey` (collision-safe monotonic
 * bump on the partition bucket AND global epoch slot).
 */
export function publishRevocationEpochAtomic(
  view: ControlEpochMemoryView,
  partitionKey: string,
  minTargetEpoch = 1,
): { bucketIndex: number; bucketEpoch: number; globalEpoch: number } {
  assertValidEpoch(minTargetEpoch);
  const bucketIndex = hashPartitionBucket(partitionKey, view.bucketCount);
  const slotIndex = PARTITION_SLOTS_START + bucketIndex;
  const bucketEpoch = monotonicBumpSlot(view.int32, slotIndex, minTargetEpoch);
  const globalEpoch = monotonicBumpSlot(
    view.int32,
    GLOBAL_EPOCH_SLOT,
    bucketEpoch,
  );
  return { bucketIndex, bucketEpoch, globalEpoch };
}

export function writeHeartbeatSync(
  view: ControlEpochMemoryView,
  nowMs: number = Date.now(),
): void {
  Atomics.store(view.heartbeat64, 0, BigInt(Math.trunc(nowMs)));
}

export function readHeartbeatMsSync(view: ControlEpochMemoryView): number {
  return Number(Atomics.load(view.heartbeat64, 0));
}

export function setControlHealthSync(
  view: ControlEpochMemoryView,
  state: ControlHealthState,
): void {
  Atomics.store(view.int32, HEALTH_FLAG_SLOT, state);
}

export function readControlHealthSync(
  view: ControlEpochMemoryView,
): ControlHealthState {
  return Atomics.load(view.int32, HEALTH_FLAG_SLOT) as ControlHealthState;
}

export function readGlobalEpochSync(view: ControlEpochMemoryView): number {
  return Atomics.load(view.int32, GLOBAL_EPOCH_SLOT);
}

/**
 * Reads ONLY the exact partition bucket slot without taking max() with the tenant wildcard slot.
 * Required by P0-1 so a prior tenant-wide revocation (e.g. wildcard bucket=1) NEVER masks
 * an opportunity-scoped revocation advancing from 0 -> 1.
 */
export function readExactPartitionBucketSync(
  view: ControlEpochMemoryView,
  partitionKey: string,
): number {
  const exactBucket = hashPartitionBucket(partitionKey, view.bucketCount);
  return Atomics.load(view.int32, PARTITION_SLOTS_START + exactBucket);
}

/**
 * Synchronous fail-closed guard checking health, heartbeat freshness, and ONLY the exact
 * partition bucket slot (without mixing with wildcard). Callers checking both tenant wildcard
 * and opportunity partitions freeze and assert each raw slot independently.
 */
export function assertExactPartitionNotRevokedSync(
  view: ControlEpochMemoryView,
  partitionKey: string,
  expectedRawBucketEpoch: number,
  maxHeartbeatAgeMs: number = DEFAULT_MAX_HEARTBEAT_AGE_MS,
  nowMs: number = Date.now(),
): void {
  if (!view || !view.int32 || !view.heartbeat64) {
    throw new ControlRevocationError(
      'CONTROL_PLANE_UNHEALTHY',
      'Control plane shared memory view is uninitialized; failing closed',
      {
        partitionKey,
        expectedEpoch: expectedRawBucketEpoch,
        observedEpoch: -1,
        heartbeatAgeMs: Number.POSITIVE_INFINITY,
      },
    );
  }

  const health = Atomics.load(view.int32, HEALTH_FLAG_SLOT);
  if (health !== CONTROL_HEALTH_OK) {
    throw new ControlRevocationError(
      'CONTROL_PLANE_UNHEALTHY',
      `Control plane is not healthy (state=${health}); failing closed`,
      {
        partitionKey,
        expectedEpoch: expectedRawBucketEpoch,
        observedEpoch: Atomics.load(view.int32, GLOBAL_EPOCH_SLOT),
        heartbeatAgeMs: Number.POSITIVE_INFINITY,
      },
    );
  }

  if (!Number.isFinite(maxHeartbeatAgeMs) || maxHeartbeatAgeMs <= 0) {
    throw new ControlRevocationError(
      'HEARTBEAT_EXPIRED_FAIL_CLOSED',
      `Invalid maxHeartbeatAgeMs (${String(maxHeartbeatAgeMs)}); failing closed`,
      {
        partitionKey,
        expectedEpoch: expectedRawBucketEpoch,
        observedEpoch: Atomics.load(view.int32, GLOBAL_EPOCH_SLOT),
        heartbeatAgeMs: Number.POSITIVE_INFINITY,
      },
    );
  }

  const lastHeartbeatBig = Atomics.load(view.heartbeat64, 0);
  const heartbeatAgeMs =
    lastHeartbeatBig <= 0n
      ? Number.POSITIVE_INFINITY
      : nowMs - Number(lastHeartbeatBig);

  if (!Number.isFinite(nowMs) || heartbeatAgeMs > maxHeartbeatAgeMs) {
    throw new ControlRevocationError(
      'HEARTBEAT_EXPIRED_FAIL_CLOSED',
      `Control plane heartbeat expired (${heartbeatAgeMs}ms > ${maxHeartbeatAgeMs}ms); failing closed`,
      {
        partitionKey,
        expectedEpoch: expectedRawBucketEpoch,
        observedEpoch: Atomics.load(view.int32, GLOBAL_EPOCH_SLOT),
        heartbeatAgeMs,
      },
    );
  }

  const observedExact = readExactPartitionBucketSync(view, partitionKey);
  if (observedExact > expectedRawBucketEpoch) {
    throw new ControlRevocationError(
      'REVOKED',
      `Exact partition ${partitionKey} revoked (observedRawEpoch=${observedExact} > expectedRawEpoch=${expectedRawBucketEpoch})`,
      {
        partitionKey,
        expectedEpoch: expectedRawBucketEpoch,
        observedEpoch: observedExact,
        heartbeatAgeMs,
      },
    );
  }
}

export function readPartitionEpochSync(
  view: ControlEpochMemoryView,
  partitionKey: string,
): number {
  const exactBucket = hashPartitionBucket(partitionKey, view.bucketCount);
  const exactEpoch = Atomics.load(
    view.int32,
    PARTITION_SLOTS_START + exactBucket,
  );
  const wildcardBucket = hashTenantWildcardBucket(
    partitionKey,
    view.bucketCount,
  );
  if (wildcardBucket === exactBucket) {
    return exactEpoch;
  }
  const wildcardEpoch = Atomics.load(
    view.int32,
    PARTITION_SLOTS_START + wildcardBucket,
  );
  return exactEpoch >= wildcardEpoch ? exactEpoch : wildcardEpoch;
}

/**
 * Zero-allocation synchronous fail-closed guard for lowest egress write layer
 * and pre-commit atomic command fences (C01 + Patch-1).
 *
 * Immediately throws ControlRevocationError when:
 * 1. Control-plane health flag !== CONTROL_HEALTH_OK
 * 2. Heartbeat timestamp is missing or older than maxHeartbeatAgeMs (fail-closed)
 * 3. Exact partition bucket epoch > expectedEpoch OR tenant wildcard bucket epoch > expectedEpoch
 */
export function assertNotRevokedSync(
  view: ControlEpochMemoryView,
  partitionKey: string,
  expectedEpoch: number,
  maxHeartbeatAgeMs: number = DEFAULT_MAX_HEARTBEAT_AGE_MS,
  nowMs: number = Date.now(),
): void {
  if (!view || !view.int32 || !view.heartbeat64) {
    throw new ControlRevocationError(
      'CONTROL_PLANE_UNHEALTHY',
      'Control plane shared memory view is uninitialized; failing closed',
      {
        partitionKey,
        expectedEpoch,
        observedEpoch: -1,
        heartbeatAgeMs: Number.POSITIVE_INFINITY,
      },
    );
  }

  const health = Atomics.load(view.int32, HEALTH_FLAG_SLOT);
  if (health !== CONTROL_HEALTH_OK) {
    throw new ControlRevocationError(
      'CONTROL_PLANE_UNHEALTHY',
      `Control plane is not healthy (state=${health}); failing closed`,
      {
        partitionKey,
        expectedEpoch,
        observedEpoch: Atomics.load(view.int32, GLOBAL_EPOCH_SLOT),
        heartbeatAgeMs: Number.POSITIVE_INFINITY,
      },
    );
  }

  if (!Number.isFinite(maxHeartbeatAgeMs) || maxHeartbeatAgeMs <= 0) {
    throw new ControlRevocationError(
      'HEARTBEAT_EXPIRED_FAIL_CLOSED',
      `Invalid maxHeartbeatAgeMs (${String(maxHeartbeatAgeMs)}); failing closed`,
      {
        partitionKey,
        expectedEpoch,
        observedEpoch: Atomics.load(view.int32, GLOBAL_EPOCH_SLOT),
        heartbeatAgeMs: Number.POSITIVE_INFINITY,
      },
    );
  }

  const lastHeartbeatBig = Atomics.load(view.heartbeat64, 0);
  const heartbeatAgeMs =
    lastHeartbeatBig <= 0n
      ? Number.POSITIVE_INFINITY
      : nowMs - Number(lastHeartbeatBig);

  if (!Number.isFinite(nowMs) || heartbeatAgeMs > maxHeartbeatAgeMs) {
    throw new ControlRevocationError(
      'HEARTBEAT_EXPIRED_FAIL_CLOSED',
      `Control plane heartbeat expired (${heartbeatAgeMs}ms > ${maxHeartbeatAgeMs}ms); failing closed`,
      {
        partitionKey,
        expectedEpoch,
        observedEpoch: Atomics.load(view.int32, GLOBAL_EPOCH_SLOT),
        heartbeatAgeMs,
      },
    );
  }

  const exactBucket = hashPartitionBucket(partitionKey, view.bucketCount);
  const exactEpoch = Atomics.load(
    view.int32,
    PARTITION_SLOTS_START + exactBucket,
  );
  if (exactEpoch > expectedEpoch) {
    throw new ControlRevocationError(
      'REVOKED',
      `Partition ${partitionKey} revoked (observedEpoch=${exactEpoch} > expectedEpoch=${expectedEpoch})`,
      {
        partitionKey,
        expectedEpoch,
        observedEpoch: exactEpoch,
        heartbeatAgeMs,
      },
    );
  }

  const wildcardBucket = hashTenantWildcardBucket(
    partitionKey,
    view.bucketCount,
  );
  if (wildcardBucket !== exactBucket) {
    const wildcardEpoch = Atomics.load(
      view.int32,
      PARTITION_SLOTS_START + wildcardBucket,
    );
    if (wildcardEpoch > expectedEpoch) {
      throw new ControlRevocationError(
        'REVOKED',
        `Tenant wildcard revoked for ${partitionKey} (observedEpoch=${wildcardEpoch} > expectedEpoch=${expectedEpoch})`,
        {
          partitionKey,
          expectedEpoch,
          observedEpoch: wildcardEpoch,
          heartbeatAgeMs,
        },
      );
    }
  }
}

/**
 * Non-throwing zero-allocation check mirroring assertNotRevokedSync.
 */
export function isEgressAllowedSync(
  view: ControlEpochMemoryView,
  partitionKey: string,
  expectedEpoch: number,
  maxHeartbeatAgeMs: number = DEFAULT_MAX_HEARTBEAT_AGE_MS,
  nowMs: number = Date.now(),
): boolean {
  if (Atomics.load(view.int32, HEALTH_FLAG_SLOT) !== CONTROL_HEALTH_OK) {
    return false;
  }
  const lastHeartbeatBig = Atomics.load(view.heartbeat64, 0);
  if (
    lastHeartbeatBig <= 0n ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(maxHeartbeatAgeMs) ||
    maxHeartbeatAgeMs <= 0 ||
    nowMs - Number(lastHeartbeatBig) > maxHeartbeatAgeMs
  ) {
    return false;
  }
  const exactBucket = hashPartitionBucket(partitionKey, view.bucketCount);
  if (
    Atomics.load(view.int32, PARTITION_SLOTS_START + exactBucket) >
    expectedEpoch
  ) {
    return false;
  }
  const wildcardBucket = hashTenantWildcardBucket(
    partitionKey,
    view.bucketCount,
  );
  if (
    wildcardBucket !== exactBucket &&
    Atomics.load(view.int32, PARTITION_SLOTS_START + wildcardBucket) >
      expectedEpoch
  ) {
    return false;
  }
  return true;
}
