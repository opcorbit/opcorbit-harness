import type { Actor } from '@contracts/identity';
import {
  SseEventFrameSchema,
  type SseEventFrame,
} from '@contracts/http-sse';

export interface AuthorizedProgressCounts {
  completedCount: number;
  totalCount: number;
  invalidatedCount: number;
  authorizedVisibleCount: number;
}

export interface InternalSsePublication {
  tenantId: string;
  projectId: string | null;
  targetActorId?: string | null;
  eventType: SseEventFrame['eventType'];
  resourceId: string;
  resourceVersion: number;
  policyEpoch: number;
  controlEpoch: number;
  emittedAt?: string;
  dedupeKey?: string;
  /**
   * Computes strictly caller-authorized visibility & progress count (G05).
   * Returning null suppresses the event completely for this subscriber.
   */
  projectForActor: (actor: Actor) => {
    authorized: boolean;
    authorizedVisibleCount: number;
  };
}

interface StoredInternalEvent {
  internalId: number;
  tenantId: string;
  projectId: string | null;
  targetActorId: string | null;
  eventType: SseEventFrame['eventType'];
  resourceId: string;
  resourceVersion: number;
  policyEpoch: number;
  controlEpoch: number;
  emittedAt: string;
  dedupeKey: string | null;
  projectForActor: InternalSsePublication['projectForActor'];
}

export interface SseGapResyncDirective {
  gapDetected: true;
  requiresSnapshotReload: true;
  tenantId: string;
  actorId: string;
  lastEventIdReceived: string;
  expectedNextSeq: number;
  earliestAvailableSeq: number;
  latestSeq: number;
  emittedAt: string;
}

export interface SseCatchupResult {
  gapDetected: boolean;
  resyncDirective: SseGapResyncDirective | null;
  frames: SseEventFrame[];
  latestSeq: number;
}

interface SubscriberEntry {
  actor: Actor;
  onFrame: (frame: SseEventFrame) => void;
}

export function formatSseFrame(frame: SseEventFrame): string {
  return `id: ${frame.cursor}\nevent: ${frame.eventType}\ndata: ${JSON.stringify(frame)}\n\n`;
}

export function formatSseResyncDirective(directive: SseGapResyncDirective): string {
  return `event: resync\ndata: ${JSON.stringify(directive)}\n\n`;
}

export function parseLastEventSeq(lastEventId: string | null): number | null {
  if (!lastEventId || lastEventId.trim().length === 0) {
    return null;
  }
  const trimmed = lastEventId.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  const cursorMatch = /_(\d+)$/.exec(trimmed);
  if (cursorMatch && cursorMatch[1]) {
    const parsed = Number.parseInt(cursorMatch[1], 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

interface ActorCursorLog {
  nextSeq: number;
  frames: SseEventFrame[];
}

/**
 * Authorized-Projection SSE Bus (U · G05 + F02):
 * - Maintains strictly monotonic per-actor authorized sequence numbers so
 *   unauthorized events NEVER leak via sequence gaps or raw totals.
 * - Retains bounded ring buffer per actor for deterministic Last-Event-ID replay
 *   and F02 gap detection (`gapDetected: true` -> snapshot reload directive).
 * - Suppresses duplicate publications via dedupeKey.
 */
export class SseBus {
  private readonly maxHistoryPerActor: number;
  private readonly tenantEvents = new Map<string, StoredInternalEvent[]>();
  private readonly seenDedupeKeys = new Set<string>();
  private readonly actorLogs = new Map<string, ActorCursorLog>();
  private readonly subscribers = new Set<SubscriberEntry>();
  private internalCounter = 0;

  constructor(options: { maxHistoryPerActor?: number } = {}) {
    this.maxHistoryPerActor = Math.max(2, options.maxHistoryPerActor ?? 200);
  }

  private actorLogKey(tenantId: string, actorId: string): string {
    return `${tenantId}::${actorId}`;
  }

  private getOrCreateActorLog(tenantId: string, actorId: string): ActorCursorLog {
    const key = this.actorLogKey(tenantId, actorId);
    let log = this.actorLogs.get(key);
    if (!log) {
      log = { nextSeq: 1, frames: [] };
      this.actorLogs.set(key, log);
    }
    return log;
  }

  private appendActorFrame(
    actor: Actor,
    event: StoredInternalEvent,
    authorizedVisibleCount: number,
  ): SseEventFrame {
    const log = this.getOrCreateActorLog(actor.tenantId, actor.actorId);
    const seq = log.nextSeq;
    log.nextSeq += 1;

    const frame = SseEventFrameSchema.parse({
      seq,
      cursor: `cur_${actor.tenantId}_${actor.actorId}_${seq}`,
      eventType: event.eventType,
      tenantId: event.tenantId,
      resourceId: event.resourceId,
      resourceVersion: event.resourceVersion,
      policyEpoch: event.policyEpoch,
      controlEpoch: event.controlEpoch,
      authorizedVisibleCount,
      projectionScope: 'caller_authorized_only',
      emittedAt: event.emittedAt,
    });

    log.frames.push(frame);
    if (log.frames.length > this.maxHistoryPerActor) {
      log.frames.splice(0, log.frames.length - this.maxHistoryPerActor);
    }
    return frame;
  }

  /**
   * Publishes an event and projects it ONLY to actors authorized to see it.
   * Passing `knownActors` ensures offline actors also advance their authorized log
   * for Last-Event-ID catch-up and gap detection.
   */
  publish(
    publication: InternalSsePublication,
    knownActors: ReadonlyArray<Actor>,
  ): { published: boolean; deliveredActorIds: string[] } {
    if (publication.dedupeKey) {
      const compositeKey = `${publication.tenantId}::${publication.dedupeKey}`;
      if (this.seenDedupeKeys.has(compositeKey)) {
        return { published: false, deliveredActorIds: [] };
      }
      this.seenDedupeKeys.add(compositeKey);
    }

    this.internalCounter += 1;
    const stored: StoredInternalEvent = {
      internalId: this.internalCounter,
      tenantId: publication.tenantId,
      projectId: publication.projectId,
      targetActorId: publication.targetActorId ?? null,
      eventType: publication.eventType,
      resourceId: publication.resourceId,
      resourceVersion: publication.resourceVersion,
      policyEpoch: publication.policyEpoch,
      controlEpoch: publication.controlEpoch,
      emittedAt: publication.emittedAt ?? new Date().toISOString(),
      dedupeKey: publication.dedupeKey ?? null,
      projectForActor: publication.projectForActor,
    };

    const list = this.tenantEvents.get(stored.tenantId) ?? [];
    list.push(stored);
    if (list.length > this.maxHistoryPerActor * 4) {
      list.splice(0, list.length - this.maxHistoryPerActor * 4);
    }
    this.tenantEvents.set(stored.tenantId, list);

    // Project once per unique authorized actor in this tenant
    const projectedFramesByActor = new Map<string, SseEventFrame>();
    const actorPool = new Map<string, Actor>();
    for (const actor of knownActors) {
      if (actor.tenantId === stored.tenantId) {
        actorPool.set(actor.actorId, actor);
      }
    }
    for (const sub of this.subscribers) {
      if (sub.actor.tenantId === stored.tenantId) {
        actorPool.set(sub.actor.actorId, sub.actor);
      }
    }

    const deliveredActorIds: string[] = [];
    for (const actor of actorPool.values()) {
      if (stored.targetActorId && stored.targetActorId !== actor.actorId) {
        continue;
      }
      if (
        stored.projectId !== null &&
        !actor.allowedProjectIds.includes(stored.projectId)
      ) {
        continue;
      }
      const projection = stored.projectForActor(actor);
      if (!projection.authorized) {
        continue;
      }
      const frame = this.appendActorFrame(
        actor,
        stored,
        projection.authorizedVisibleCount,
      );
      projectedFramesByActor.set(actor.actorId, frame);
      deliveredActorIds.push(actor.actorId);
    }

    for (const sub of this.subscribers) {
      if (sub.actor.tenantId !== stored.tenantId) continue;
      const frame = projectedFramesByActor.get(sub.actor.actorId);
      if (frame) {
        sub.onFrame(frame);
      }
    }

    return {
      published: true,
      deliveredActorIds: deliveredActorIds.sort((a, b) => a.localeCompare(b)),
    };
  }

  /**
   * Computes authorized catch-up frames and F02 gap detection for Last-Event-ID.
   */
  getCatchupEvents(actor: Actor, lastEventId: string | null): SseCatchupResult {
    const log = this.getOrCreateActorLog(actor.tenantId, actor.actorId);
    const latestSeq = log.nextSeq - 1;

    if (!lastEventId || lastEventId.trim().length === 0) {
      return {
        gapDetected: false,
        resyncDirective: null,
        frames: [...log.frames],
        latestSeq,
      };
    }

    const parsedSeq = parseLastEventSeq(lastEventId);
    if (parsedSeq === null) {
      return {
        gapDetected: true,
        resyncDirective: {
          gapDetected: true,
          requiresSnapshotReload: true,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          lastEventIdReceived: lastEventId,
          expectedNextSeq: 1,
          earliestAvailableSeq: log.frames[0]?.seq ?? 1,
          latestSeq,
          emittedAt: new Date().toISOString(),
        },
        frames: [...log.frames],
        latestSeq,
      };
    }

    // Duplicate / already up to date -> suppress duplicates
    if (parsedSeq === latestSeq) {
      return {
        gapDetected: false,
        resyncDirective: null,
        frames: [],
        latestSeq,
      };
    }

    // Client claims a seq ahead of server state -> stale generation, force resync
    if (parsedSeq > latestSeq) {
      return {
        gapDetected: true,
        resyncDirective: {
          gapDetected: true,
          requiresSnapshotReload: true,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          lastEventIdReceived: lastEventId,
          expectedNextSeq: parsedSeq + 1,
          earliestAvailableSeq: log.frames[0]?.seq ?? 1,
          latestSeq,
          emittedAt: new Date().toISOString(),
        },
        frames: [],
        latestSeq,
      };
    }

    const earliestAvailableSeq = log.frames[0]?.seq ?? latestSeq + 1;
    const expectedNextSeq = parsedSeq + 1;

    // Retention window evicted events between parsedSeq and earliestAvailableSeq
    if (earliestAvailableSeq > expectedNextSeq) {
      return {
        gapDetected: true,
        resyncDirective: {
          gapDetected: true,
          requiresSnapshotReload: true,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          lastEventIdReceived: lastEventId,
          expectedNextSeq,
          earliestAvailableSeq,
          latestSeq,
          emittedAt: new Date().toISOString(),
        },
        frames: log.frames.filter((f) => f.seq > parsedSeq),
        latestSeq,
      };
    }

    return {
      gapDetected: false,
      resyncDirective: null,
      frames: log.frames.filter((f) => f.seq > parsedSeq),
      latestSeq,
    };
  }

  subscribe(
    actor: Actor,
    onFrame: (frame: SseEventFrame) => void,
  ): () => void {
    const entry: SubscriberEntry = { actor, onFrame };
    this.subscribers.add(entry);
    return () => {
      this.subscribers.delete(entry);
    };
  }

  getActorFrames(actor: Actor): SseEventFrame[] {
    const log = this.getOrCreateActorLog(actor.tenantId, actor.actorId);
    return [...log.frames];
  }

  clearActorLog(tenantId: string, actorId: string): void {
    this.actorLogs.delete(this.actorLogKey(tenantId, actorId));
  }
}
