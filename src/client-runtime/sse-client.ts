import { SseEventFrameSchema, type SseEventFrame } from '@contracts/http-sse';
import { defaultScopedCache, type ScopedCacheStore } from './scoped-cache';

export type SseIngestOutcome =
  | { action: 'applied'; frame: SseEventFrame; cursor: string }
  | { action: 'ignored_duplicate_or_stale'; seq: number; lastSeq: number }
  | {
      action: 'gap_requires_snapshot_resync';
      expectedSeq: number;
      receivedSeq: number;
      lastCursor: string | null;
    }
  | { action: 'revoked_cleared_screen'; frame: SseEventFrame };

/**
 * Deterministic SSE cursor & gap detector (X2 · F02):
 * - Validates every event against SseEventFrameSchema (authorized projection only)
 * - Drops duplicate or stale seq numbers so old events NEVER overwrite newer snapshots
 * - Detects seq gaps (received > lastSeq + 1) and requests snapshot re-fetch
 * - Immediately wipes ScopedCacheStore on session.revoked
 */
export class SseCursorTracker {
  private lastSeq = 0;
  private lastCursor: string | null = null;
  private readonly cacheStore: ScopedCacheStore;

  constructor(cacheStore: ScopedCacheStore = defaultScopedCache) {
    this.cacheStore = cacheStore;
  }

  ingestRaw(rawEvent: unknown): SseIngestOutcome {
    const frame = SseEventFrameSchema.parse(rawEvent);

    if (frame.eventType === 'session.revoked') {
      this.cacheStore.clearAllOnRevocation();
      this.reset();
      return { action: 'revoked_cleared_screen', frame };
    }

    if (this.lastSeq > 0 && frame.seq <= this.lastSeq) {
      return {
        action: 'ignored_duplicate_or_stale',
        seq: frame.seq,
        lastSeq: this.lastSeq,
      };
    }

    if (this.lastSeq > 0 && frame.seq > this.lastSeq + 1) {
      return {
        action: 'gap_requires_snapshot_resync',
        expectedSeq: this.lastSeq + 1,
        receivedSeq: frame.seq,
        lastCursor: this.lastCursor,
      };
    }

    this.lastSeq = frame.seq;
    this.lastCursor = frame.cursor;
    return { action: 'applied', frame, cursor: frame.cursor };
  }

  syncAfterSnapshot(seq: number, cursor: string): void {
    if (!Number.isSafeInteger(seq) || seq < 0 || typeof cursor !== 'string' || cursor.length === 0) {
      return;
    }

    // A fresh generation can seed an empty snapshot at zero.
    if (this.lastCursor !== null && seq <= this.lastSeq) {
      return;
    }

    this.lastSeq = seq;
    this.lastCursor = cursor;
  }

  reset(): void {
    this.lastSeq = 0;
    this.lastCursor = null;
  }

  get currentSeq(): number {
    return this.lastSeq;
  }

  get currentCursor(): string | null {
    return this.lastCursor;
  }
}
