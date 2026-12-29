/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { deserialize, serialize } from 'node:v8';

export type BrowserOpsEventType =
  | 'session_opened'
  | 'navigation'
  | 'action_started'
  | 'action_completed'
  | 'action_blocked'
  | 'human_confirmation_required'
  | 'captcha_detected'
  | 'screenshot_captured'
  | 'console_error'
  | 'network_failure'
  | 'session_closed';

export interface BrowserOpsDrawerEvent {
  eventId: string;
  timestamp: string;
  sessionId: string;
  type: BrowserOpsEventType;
  url: string;
  payload: Record<string, unknown>;
}

export type BrowserOpsEventListener = (event: BrowserOpsDrawerEvent) => void;

type EventChannel = 'event' | `type:${BrowserOpsEventType}` | `session:${string}`;
type OwnedEvent = Readonly<BrowserOpsDrawerEvent>;

function copyPayload(payload: Record<string, unknown>): Record<string, unknown> {
  // Each round trip owns its binary storage and preserves Buffer's JSON representation.
  return deserialize(serialize(payload)) as Record<string, unknown>;
}

function copyEvent(event: OwnedEvent): BrowserOpsDrawerEvent {
  return { ...event, payload: copyPayload(event.payload) };
}

/**
 * Structured event bus powering real-time Web and OpcOrbit Desktop right-hand drawers.
 * Emits sanitized navigation, action trace, screenshot, and human-gate events.
 */
export class BrowserOpsEventEmitter {
  private readonly emitter = new EventEmitter<Record<EventChannel, [BrowserOpsDrawerEvent]>>();
  private readonly historyLimit: number;
  private readonly history: OwnedEvent[] = [];

  constructor(options: { historyLimit?: number } = {}) {
    this.historyLimit = options.historyLimit ?? 200;
    this.emitter.setMaxListeners(100);
  }

  publish(input: {
    sessionId: string;
    type: BrowserOpsEventType;
    url: string;
    payload?: Record<string, unknown>;
  }): BrowserOpsDrawerEvent {
    const payload = copyPayload(input.payload === undefined ? {} : input.payload);
    if (payload === null || typeof payload !== 'object' || Object.getPrototypeOf(payload) !== Object.prototype) {
      throw new TypeError('Browser operations event payload must be a record');
    }
    // Reject data that would break SSE before touching history or invoking listeners.
    JSON.stringify(payload);

    const event: OwnedEvent = {
      eventId: `evt_${crypto.randomUUID().replace(/-/g, '')}`,
      timestamp: new Date().toISOString(),
      sessionId: input.sessionId,
      type: input.type,
      url: input.url,
      payload,
    };

    this.history.push(event);
    if (this.history.length > this.historyLimit) {
      this.history.splice(0, this.history.length - this.historyLimit);
    }

    this.deliver('event', event);
    this.deliver(`type:${event.type}`, event);
    this.deliver(`session:${event.sessionId}`, event);
    return copyEvent(event);
  }

  private deliver(channel: EventChannel, event: OwnedEvent): void {
    // Take the listener snapshot when this channel starts, as EventEmitter.emit does.
    for (const listener of this.emitter.listeners(channel)) {
      const delivery = copyEvent(event);
      try {
        void Promise.resolve(listener.call(this.emitter, delivery)).catch(() => {});
      } catch {
        // A synchronous listener failure cannot interrupt other consumers.
      }
    }
  }

  onAny(listener: BrowserOpsEventListener): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }

  onType(type: BrowserOpsEventType, listener: BrowserOpsEventListener): () => void {
    const channel = `type:${type}` as const;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  onSession(sessionId: string, listener: BrowserOpsEventListener): () => void {
    const channel = `session:${sessionId}` as const;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  getRecentEvents(sessionId?: string, limit = 50): BrowserOpsDrawerEvent[] {
    const filtered = sessionId
      ? this.history.filter((e) => e.sessionId === sessionId)
      : this.history;
    return filtered.slice(-Math.max(1, limit)).map(copyEvent);
  }

  formatSseChunk(event: BrowserOpsDrawerEvent): string {
    return `id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  }

  clearSessionHistory(sessionId: string): void {
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      if (this.history[i]?.sessionId === sessionId) {
        this.history.splice(i, 1);
      }
    }
  }
}
