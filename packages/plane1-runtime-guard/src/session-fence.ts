import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createGuardAuditEvent,
  emitGuardAudit,
  type GuardAuditSink,
} from './types.ts';

export interface SessionFenceRecord {
  readonly sessionId: string;
  readonly policyEpoch: number;
  readonly fencedAt: string;
  readonly reason: string;
  readonly controlEpoch?: number;
  readonly runId?: string;
  readonly pgid?: number;
  readonly actorId?: string;
}

export interface FenceSessionInput {
  readonly sessionId: string;
  readonly policyEpoch: number;
  readonly reason: string;
  readonly fencedAt?: string;
  readonly controlEpoch?: number;
  readonly runId?: string;
  readonly pgid?: number;
  readonly actorId?: string;
}

export class SessionFencedError extends Error {
  readonly code = 'ERR_SESSION_FENCED' as const;
  readonly sessionId: string;
  readonly policyEpoch: number;
  readonly fencedAt: string;
  readonly fenceReason: string;
  readonly controlEpoch?: number;

  constructor(record: SessionFenceRecord) {
    super(
      `Session "${record.sessionId}" is permanently fenced at policyEpoch=${record.policyEpoch} (fencedAt=${record.fencedAt}, reason=${record.reason}); resume is forbidden.`,
    );
    this.name = 'SessionFencedError';
    this.sessionId = record.sessionId;
    this.policyEpoch = record.policyEpoch;
    this.fencedAt = record.fencedAt;
    this.fenceReason = record.reason;
    this.controlEpoch = record.controlEpoch;
  }
}

/**
 * Injectable persistence contract for `SessionFenceRegistry`
 * (supports in-memory, atomic file persistence, or database adapters such as PG).
 */
export interface SessionFenceStore {
  putAtomic(record: SessionFenceRecord): Promise<SessionFenceRecord>;
  get(sessionId: string): Promise<SessionFenceRecord | null>;
  has(sessionId: string): Promise<boolean>;
  list(): Promise<readonly SessionFenceRecord[]>;
}

/**
 * Fast in-memory fence store (monotonic: fenced records are never deleted).
 */
export class InMemorySessionFenceStore implements SessionFenceStore {
  private readonly records = new Map<string, SessionFenceRecord>();

  async putAtomic(record: SessionFenceRecord): Promise<SessionFenceRecord> {
    const existing = this.records.get(record.sessionId);
    if (existing) {
      const merged: SessionFenceRecord = {
        ...existing,
        policyEpoch: Math.max(existing.policyEpoch, record.policyEpoch),
        ...(record.controlEpoch !== undefined || existing.controlEpoch !== undefined
          ? {
              controlEpoch: Math.max(
                existing.controlEpoch ?? 0,
                record.controlEpoch ?? 0,
              ),
            }
          : {}),
      };
      this.records.set(record.sessionId, merged);
      return merged;
    }
    this.records.set(record.sessionId, record);
    return record;
  }

  async get(sessionId: string): Promise<SessionFenceRecord | null> {
    return this.records.get(sessionId) ?? null;
  }

  async has(sessionId: string): Promise<boolean> {
    return this.records.has(sessionId);
  }

  async list(): Promise<readonly SessionFenceRecord[]> {
    return [...this.records.values()];
  }
}

interface PersistedFenceFile {
  readonly schemaVersion: 1;
  readonly records: Record<string, SessionFenceRecord>;
}

/**
 * Crash-safe atomic file-backed fence store using write-temp + fsync + rename.
 * Ensures fenced sessions survive process restarts with zero corruption.
 */
export class FileBackedSessionFenceStore implements SessionFenceStore {
  private readonly filePath: string;
  private writeChain: Promise<void> = Promise.resolve();
  private cache = new Map<string, SessionFenceRecord>();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.loadSync();
  }

  private loadSync(): void {
    if (!fs.existsSync(this.filePath)) {
      return;
    }
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return;
    const parsed = JSON.parse(raw) as PersistedFenceFile;
    if (parsed && parsed.records && typeof parsed.records === 'object') {
      for (const [sessionId, rec] of Object.entries(parsed.records)) {
        if (rec && typeof rec.sessionId === 'string') {
          this.cache.set(sessionId, rec);
        }
      }
    }
  }

  private flushAtomicSync(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload: PersistedFenceFile = {
      schemaVersion: 1,
      records: Object.fromEntries(this.cache.entries()),
    };
    const serialized = JSON.stringify(payload, null, 2);
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, this.filePath);
  }

  async putAtomic(record: SessionFenceRecord): Promise<SessionFenceRecord> {
    let resultRecord = record;
    const task = this.writeChain.then(() => {
      const existing = this.cache.get(record.sessionId);
      if (existing) {
        resultRecord = {
          ...existing,
          policyEpoch: Math.max(existing.policyEpoch, record.policyEpoch),
          ...(record.controlEpoch !== undefined || existing.controlEpoch !== undefined
            ? {
                controlEpoch: Math.max(
                  existing.controlEpoch ?? 0,
                  record.controlEpoch ?? 0,
                ),
              }
            : {}),
        };
      }
      this.cache.set(record.sessionId, resultRecord);
      this.flushAtomicSync();
    });
    this.writeChain = task.catch(() => {
      // Keep subsequent writes operational even if a single write fails.
    });
    await task;
    return resultRecord;
  }

  async get(sessionId: string): Promise<SessionFenceRecord | null> {
    await this.writeChain;
    return this.cache.get(sessionId) ?? null;
  }

  async has(sessionId: string): Promise<boolean> {
    await this.writeChain;
    return this.cache.has(sessionId);
  }

  async list(): Promise<readonly SessionFenceRecord[]> {
    await this.writeChain;
    return [...this.cache.values()];
  }
}

export interface SessionFenceRegistryOptions {
  readonly store?: SessionFenceStore;
  readonly auditSink?: GuardAuditSink;
}

/**
 * R1-05b Permanent Session Fence Registry (`SessionFenceRegistry`).
 *
 * Atomically records every revoked/killed session (`sessionId`, `policyEpoch`,
 * `fencedAt`, `reason`). Once fenced, any subsequent `resume` attempt for that
 * `sessionId` 100% throws `SessionFencedError` (`ERR_SESSION_FENCED`).
 */
export class SessionFenceRegistry {
  private readonly store: SessionFenceStore;
  private readonly auditSink?: GuardAuditSink;
  private readonly localCache = new Map<string, SessionFenceRecord>();
  private hydrated = false;

  constructor(options: SessionFenceRegistryOptions = {}) {
    this.store = options.store ?? new InMemorySessionFenceStore();
    this.auditSink = options.auditSink;
  }

  private remember(record: SessionFenceRecord): SessionFenceRecord {
    const current = this.localCache.get(record.sessionId);
    const currentControl = current?.controlEpoch ?? -1;
    const recordControl = record.controlEpoch ?? -1;
    const currentWins =
      current !== undefined &&
      (current.policyEpoch > record.policyEpoch ||
        (current.policyEpoch === record.policyEpoch && currentControl > recordControl));
    const base = currentWins ? current : record;
    const hasControlEpoch =
      record.controlEpoch !== undefined || current?.controlEpoch !== undefined;
    const merged: SessionFenceRecord = {
      ...base,
      policyEpoch: Math.max(record.policyEpoch, current?.policyEpoch ?? 0),
      ...(hasControlEpoch
        ? { controlEpoch: Math.max(record.controlEpoch ?? 0, current?.controlEpoch ?? 0) }
        : {}),
    };
    this.localCache.set(record.sessionId, merged);
    return merged;
  }

  async hydrate(): Promise<void> {
    const records = await this.store.list();
    for (const rec of records) {
      this.remember(rec);
    }
    this.hydrated = true;
  }

  /**
   * Permanently fences `sessionId` with monotonic epoch semantics.
   * Writes synchronously to the in-memory cache first (eliminating concurrent
   * resume races during async persistence) and atomically commits to `store`.
   */
  async fenceSession(input: FenceSessionInput): Promise<SessionFenceRecord> {
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      throw new Error('SessionFenceRegistry.fenceSession requires non-empty sessionId');
    }
    if (!Number.isInteger(input.policyEpoch) || input.policyEpoch < 0) {
      throw new RangeError('policyEpoch must be a non-negative integer');
    }

    const candidate: SessionFenceRecord = {
      sessionId,
      policyEpoch: input.policyEpoch,
      fencedAt: input.fencedAt ?? new Date().toISOString(),
      reason: input.reason,
      ...(input.controlEpoch !== undefined
        ? { controlEpoch: input.controlEpoch }
        : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.pgid !== undefined ? { pgid: input.pgid } : {}),
      ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
    };

    // Immediately fence in memory before awaiting storage to close any race window
    const existingLocal = this.localCache.get(sessionId);
    if (!existingLocal) {
      this.localCache.set(sessionId, candidate);
    }

    const committed = this.remember(await this.store.putAtomic(candidate));

    emitGuardAudit(
      this.auditSink,
      createGuardAuditEvent({
        category: 'session_fence',
        action: 'session_fenced',
        severity: 'critical',
        reason: committed.reason,
        sessionId: committed.sessionId,
        runId: committed.runId,
        policyEpoch: committed.policyEpoch,
        controlEpoch: committed.controlEpoch,
        details: {
          fencedAt: committed.fencedAt,
          pgid: committed.pgid ?? null,
          actorId: committed.actorId ?? null,
        },
      }),
    );

    return committed;
  }

  async getFenceRecord(sessionId: string): Promise<SessionFenceRecord | null> {
    const trimmed = sessionId.trim();
    const cached = this.localCache.get(trimmed);
    if (cached) return cached;
    const stored = await this.store.get(trimmed);
    return stored ? this.remember(stored) : this.localCache.get(trimmed) ?? null;
  }

  async isFenced(sessionId: string): Promise<boolean> {
    return (await this.getFenceRecord(sessionId)) !== null;
  }

  isFencedSync(sessionId: string): boolean {
    return this.localCache.has(sessionId.trim());
  }

  /**
   * Asserts that `sessionId` has NEVER been fenced; 100% throws `SessionFencedError`
   * (`code: 'ERR_SESSION_FENCED'`) if fenced.
   */
  async assertResumeAllowed(sessionId: string): Promise<void> {
    if (!this.hydrated) {
      await this.hydrate();
    }
    const record = await this.getFenceRecord(sessionId);
    if (record) {
      emitGuardAudit(
        this.auditSink,
        createGuardAuditEvent({
          category: 'session_fence',
          action: 'resume_blocked_fenced',
          severity: 'warn',
          reason: `Blocked resume of fenced session "${record.sessionId}"`,
          sessionId: record.sessionId,
          policyEpoch: record.policyEpoch,
          controlEpoch: record.controlEpoch,
          details: {
            fencedAt: record.fencedAt,
            fenceReason: record.reason,
          },
        }),
      );
      throw new SessionFencedError(record);
    }
  }

  assertResumeAllowedSync(sessionId: string): void {
    const record = this.localCache.get(sessionId.trim());
    if (record) {
      throw new SessionFencedError(record);
    }
  }

  async guardResume<T>(
    sessionId: string,
    resumeFn: () => Promise<T> | T,
  ): Promise<T> {
    await this.assertResumeAllowed(sessionId);
    this.assertResumeAllowedSync(sessionId);
    return await resumeFn();
  }

  async listFencedSessions(): Promise<readonly SessionFenceRecord[]> {
    const list = await this.store.list();
    const merged = list.map((rec) => this.remember(rec));
    this.hydrated = true;
    return merged;
  }
}
