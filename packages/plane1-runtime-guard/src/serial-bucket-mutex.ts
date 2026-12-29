import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  createGuardAuditEvent,
  emitGuardAudit,
  type GuardAuditSink,
} from './types.ts';

export const DEFAULT_SERIAL_BUCKET_KEY = '3p' as const;

export type SerialAcquireMode = 'reject' | 'queue';

export class SerialBucketContentionError extends Error {
  readonly code = 'ERR_SERIAL_BUCKET_BUSY' as const;
  readonly bucketKey: string;
  readonly requesterId: string;
  readonly holderId: string;
  readonly holderAcquiredAt: string;
  readonly queueDepth: number;
  readonly reason: 'busy_rejected' | 'queue_timeout' | 'queue_aborted';

  constructor(params: {
    bucketKey: string;
    requesterId: string;
    holderId: string;
    holderAcquiredAt: string;
    queueDepth: number;
    reason: 'busy_rejected' | 'queue_timeout' | 'queue_aborted';
    message?: string;
  }) {
    super(
      params.message ??
        `Serial bucket "${params.bucketKey}" (concurrency=1) is occupied by holder "${params.holderId}" (${params.reason})`,
    );
    this.name = 'SerialBucketContentionError';
    this.bucketKey = params.bucketKey;
    this.requesterId = params.requesterId;
    this.holderId = params.holderId;
    this.holderAcquiredAt = params.holderAcquiredAt;
    this.queueDepth = params.queueDepth;
    this.reason = params.reason;
  }
}

export interface SerialBucketLease {
  readonly bucketKey: string;
  readonly holderId: string;
  readonly leaseToken: string;
  readonly acquiredAt: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  isReleased(): boolean;
  release(reason?: string): void;
}

export interface SerialBucketLockState {
  readonly bucketKey: string;
  readonly maxConcurrency: 1;
  readonly locked: boolean;
  readonly holderId: string | null;
  readonly leaseToken: string | null;
  readonly acquiredAt: string | null;
  readonly queueDepth: number;
  readonly queuedHolderIds: readonly string[];
}

export interface SerialBucketAcquireOptions {
  readonly bucketKey?: string;
  readonly holderId: string;
  readonly mode?: SerialAcquireMode;
  readonly waitTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface ActiveSlot {
  readonly bucketKey: string;
  readonly holderId: string;
  readonly leaseToken: string;
  readonly acquiredAt: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  released: boolean;
}

interface QueuedWaiter {
  readonly holderId: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  readonly resolve: (lease: SerialBucketLease) => void;
  readonly abort: () => void;
  readonly cleanup: () => void;
  settled: boolean;
}

interface BucketSlotTable {
  active: ActiveSlot | null;
  queue: QueuedWaiter[];
}

function queueAbortedError(
  bucketKey: string,
  requesterId: string,
  holder: ActiveSlot | null | undefined,
  queueDepth: number,
): SerialBucketContentionError {
  return new SerialBucketContentionError({
    bucketKey,
    requesterId,
    holderId: holder?.holderId ?? '',
    holderAcquiredAt: holder?.acquiredAt ?? '',
    queueDepth,
    reason: 'queue_aborted',
    message: holder
      ? undefined
      : `Serial bucket "${bucketKey}" acquisition aborted for "${requesterId}" (queue_aborted)`,
  });
}

export interface SerialBucketMutexOptions {
  readonly auditSink?: GuardAuditSink;
}

/**
 * R1-04 Strict Serial Bucket Mutex (concurrency = 1).
 * Primarily governs Anthropic/3p buckets so a second concurrent request either
 * queues in strict FIFO order or fails fast with the active holderId.
 */
export class SerialBucketMutex {
  private readonly buckets = new Map<string, BucketSlotTable>();
  private readonly auditSink?: GuardAuditSink;

  constructor(options: SerialBucketMutexOptions = {}) {
    this.auditSink = options.auditSink;
  }

  private getOrCreateTable(bucketKey: string): BucketSlotTable {
    let table = this.buckets.get(bucketKey);
    if (!table) {
      table = { active: null, queue: [] };
      this.buckets.set(bucketKey, table);
    }
    return table;
  }

  private createLease(table: BucketSlotTable, slot: ActiveSlot): SerialBucketLease {
    const release = (reason = 'normal_release') => {
      if (slot.released) return;
      slot.released = true;
      if (table.active?.leaseToken === slot.leaseToken) {
        table.active = null;
        emitGuardAudit(
          this.auditSink,
          createGuardAuditEvent({
            category: 'serial_bucket_mutex',
            action: 'released',
            severity: 'info',
            reason,
            runId: slot.holderId,
            details: {
              bucketKey: slot.bucketKey,
              holderId: slot.holderId,
              leaseToken: slot.leaseToken,
              remainingQueueDepth: table.queue.length,
            },
          }),
        );
        this.grantNextInQueue(slot.bucketKey, table);
      }
    };

    return {
      bucketKey: slot.bucketKey,
      holderId: slot.holderId,
      leaseToken: slot.leaseToken,
      acquiredAt: slot.acquiredAt,
      metadata: slot.metadata,
      isReleased: () => slot.released,
      release,
    };
  }

  private grantNextInQueue(bucketKey: string, table: BucketSlotTable): void {
    while (table.queue.length > 0 && table.active === null) {
      const waiter = table.queue.shift()!;
      if (waiter.settled) continue;
      // A preceding abort listener can release the holder before our listener runs.
      if (waiter.signal?.aborted) {
        waiter.abort();
        continue;
      }
      waiter.settled = true;
      waiter.cleanup();

      const slot: ActiveSlot = {
        bucketKey,
        holderId: waiter.holderId,
        leaseToken: `lease_${randomUUID()}`,
        acquiredAt: new Date().toISOString(),
        metadata: waiter.metadata,
        released: false,
      };
      table.active = slot;
      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'serial_bucket_mutex',
          action: 'acquired_from_queue',
          severity: 'info',
          reason: 'Granted strict serial bucket lock from FIFO queue',
          runId: slot.holderId,
          details: {
            bucketKey,
            holderId: slot.holderId,
            leaseToken: slot.leaseToken,
            remainingQueueDepth: table.queue.length,
          },
        }),
      );
      waiter.resolve(this.createLease(table, slot));
      return;
    }
  }

  async acquire(options: SerialBucketAcquireOptions): Promise<SerialBucketLease> {
    const bucketKey = options.bucketKey ?? DEFAULT_SERIAL_BUCKET_KEY;
    const mode = options.mode ?? 'reject';
    const holderId = options.holderId.trim();
    if (!holderId) {
      throw new Error('SerialBucketMutex.acquire requires a non-empty holderId');
    }

    const signal = options.signal;
    if (signal?.aborted) {
      const existing = this.buckets.get(bucketKey);
      throw queueAbortedError(bucketKey, holderId, existing?.active, existing?.queue.length ?? 0);
    }

    const table = this.getOrCreateTable(bucketKey);

    if (table.active === null) {
      const slot: ActiveSlot = {
        bucketKey,
        holderId,
        leaseToken: `lease_${randomUUID()}`,
        acquiredAt: new Date().toISOString(),
        metadata: options.metadata,
        released: false,
      };
      table.active = slot;
      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'serial_bucket_mutex',
          action: 'acquired',
          severity: 'info',
          reason: `Acquired strict serial bucket lock for "${bucketKey}"`,
          runId: holderId,
          details: {
            bucketKey,
            holderId,
            leaseToken: slot.leaseToken,
          },
        }),
      );
      return this.createLease(table, slot);
    }

    const currentHolder = table.active;

    if (mode === 'reject') {
      const err = new SerialBucketContentionError({
        bucketKey,
        requesterId: holderId,
        holderId: currentHolder.holderId,
        holderAcquiredAt: currentHolder.acquiredAt,
        queueDepth: table.queue.length,
        reason: 'busy_rejected',
        message: `3p 严格串行锁被占用：桶 "${bucketKey}" 并发上限=1，当前占用者=${currentHolder.holderId}，拒绝并发请求=${holderId}`,
      });
      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'serial_bucket_mutex',
          action: 'rejected_busy',
          severity: 'warn',
          reason: err.message,
          runId: holderId,
          details: {
            bucketKey,
            requesterId: holderId,
            holderId: currentHolder.holderId,
            holderAcquiredAt: currentHolder.acquiredAt,
            queueDepth: table.queue.length,
          },
        }),
      );
      throw err;
    }

    return new Promise<SerialBucketLease>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let abortListener: Disposable | undefined;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        abortListener?.[Symbol.dispose]();
      };

      const removeFromQueue = (target: QueuedWaiter) => {
        const idx = table.queue.indexOf(target);
        if (idx >= 0) {
          table.queue.splice(idx, 1);
        }
      };

      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        removeFromQueue(waiter);
        reject(
          queueAbortedError(bucketKey, holderId, table.active ?? currentHolder, table.queue.length),
        );
      };

      const waiter: QueuedWaiter = {
        holderId,
        metadata: options.metadata,
        signal,
        resolve,
        abort: onAbort,
        cleanup,
        settled: false,
      };

      if (signal) {
        abortListener = addAbortListener(signal, onAbort);
      }

      if (
        typeof options.waitTimeoutMs === 'number' &&
        Number.isFinite(options.waitTimeoutMs) &&
        options.waitTimeoutMs >= 0
      ) {
        timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanup();
          removeFromQueue(waiter);
          const activeNow = table.active ?? currentHolder;
          reject(
            new SerialBucketContentionError({
              bucketKey,
              requesterId: holderId,
              holderId: activeNow.holderId,
              holderAcquiredAt: activeNow.acquiredAt,
              queueDepth: table.queue.length,
              reason: 'queue_timeout',
              message: `3p 严格串行锁排队超时（${options.waitTimeoutMs}ms）：当前占用者=${activeNow.holderId}，等待者=${holderId}`,
            }),
          );
        }, options.waitTimeoutMs);
        timer.unref();
      }

      table.queue.push(waiter);
      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'serial_bucket_mutex',
          action: 'queued',
          severity: 'info',
          reason: `Queued request "${holderId}" behind active holder "${currentHolder.holderId}" on bucket "${bucketKey}"`,
          runId: holderId,
          details: {
            bucketKey,
            requesterId: holderId,
            holderId: currentHolder.holderId,
            queuePosition: table.queue.length,
          },
        }),
      );
    });
  }

  /**
   * Forcefully releases an active lock by holderId or leaseToken (e.g., on C01 kill or stall reap),
   * immediately unblocking the next FIFO waiter without deadlock.
   */
  forceRelease(
    holderIdOrToken: string,
    reason: string,
    bucketKey: string = DEFAULT_SERIAL_BUCKET_KEY,
  ): boolean {
    const table = this.buckets.get(bucketKey);
    if (!table || !table.active) return false;
    const active = table.active;
    if (
      active.holderId !== holderIdOrToken &&
      active.leaseToken !== holderIdOrToken
    ) {
      return false;
    }
    active.released = true;
    table.active = null;
    emitGuardAudit(
      this.auditSink,
      createGuardAuditEvent({
        category: 'serial_bucket_mutex',
        action: 'force_released',
        severity: 'warn',
        reason,
        runId: active.holderId,
        details: {
          bucketKey,
          holderId: active.holderId,
          leaseToken: active.leaseToken,
          remainingQueueDepth: table.queue.length,
        },
      }),
    );
    this.grantNextInQueue(bucketKey, table);
    return true;
  }

  getState(bucketKey: string = DEFAULT_SERIAL_BUCKET_KEY): SerialBucketLockState {
    const table = this.buckets.get(bucketKey);
    const active = table?.active ?? null;
    return {
      bucketKey,
      maxConcurrency: 1,
      locked: active !== null,
      holderId: active?.holderId ?? null,
      leaseToken: active?.leaseToken ?? null,
      acquiredAt: active?.acquiredAt ?? null,
      queueDepth: table?.queue.length ?? 0,
      queuedHolderIds: table ? table.queue.map((w) => w.holderId) : [],
    };
  }

  getAllStates(): Record<string, SerialBucketLockState> {
    const out: Record<string, SerialBucketLockState> = {
      [DEFAULT_SERIAL_BUCKET_KEY]: this.getState(DEFAULT_SERIAL_BUCKET_KEY),
    };
    for (const key of this.buckets.keys()) {
      out[key] = this.getState(key);
    }
    return out;
  }
}
