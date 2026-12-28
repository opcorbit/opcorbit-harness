/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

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

/**
 * Structured event bus powering real-time Web and OpcOrbit Desktop right-hand drawers.
 * Emits sanitized navigation, action trace, screenshot, and human-gate events.
 */
export class BrowserOpsEventEmitter {
  private readonly emitter = new EventEmitter();
  private readonly historyLimit: number;
  private readonly history: BrowserOpsDrawerEvent[] = [];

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
    const event: BrowserOpsDrawerEvent = {
      eventId: `evt_${crypto.randomUUID().replace(/-/g, '')}`,
      timestamp: new Date().toISOString(),
      sessionId: input.sessionId,
      type: input.type,
      url: input.url,
      payload: input.payload ?? {},
    };

    this.history.push(event);
    if (this.history.length > this.historyLimit) {
      this.history.splice(0, this.history.length - this.historyLimit);
    }

    this.emitter.emit('event', event);
    this.emitter.emit(`type:${event.type}`, event);
    this.emitter.emit(`session:${event.sessionId}`, event);
    return event;
  }

  onAny(listener: BrowserOpsEventListener): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }

  onType(type: BrowserOpsEventType, listener: BrowserOpsEventListener): () => void {
    const channel = `type:${type}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  onSession(sessionId: string, listener: BrowserOpsEventListener): () => void {
    const channel = `session:${sessionId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  getRecentEvents(sessionId?: string, limit = 50): BrowserOpsDrawerEvent[] {
    const filtered = sessionId
      ? this.history.filter((e) => e.sessionId === sessionId)
      : this.history;
    return filtered.slice(-Math.max(1, limit));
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
