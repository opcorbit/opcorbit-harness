/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isDetachedRunnerEvent,
  type DetachedRunnerEvent,
} from '../../plane1-remote-and-push/src/runner/server';
import type { DetachedRunnerRead } from '../../plane1-remote-and-push/src/runner/coordinator';

import { encodeIp01RecoveryKey, nextIp01Sequence, parseIp01RecoveryKey, type T5SequenceKey } from './ip01-contracts.js';

export type DetachEvent = DetachedRunnerEvent;
type WithoutEventEnvelope<Event> = Event extends DetachEvent ? Omit<Event, 'dispatchId' | 'seq' | 'ts'> : never;
export type DetachEventInput = WithoutEventEnvelope<DetachEvent>;
type OutputEvent = { recoveryKey?: string } & Extract<DetachEvent, { type: 'stdout' | 'stderr' }>;

export interface DetachBinding {
  readonly tenantId: string;
  readonly projectId?: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly operationId: string;
  readonly sourceId: string;
  readonly sourceRevision: string;
  /** One authorization for this specific tenant, source and revision. */
  readonly authorizationId: string;
  readonly controlEpoch: number;
  readonly recoveryKey?: string;
}

export interface DetachAssignment {
  readonly nodeId: string;
  readonly endpointUrl: string;
  /** Expiry of the original execution lease, as epoch milliseconds. */
  readonly leaseExpiresAt: number;
}

export interface DetachReceipt {
  readonly operationId: string;
  readonly acceptedAt: string;
}

export interface RecordedDetachDecision {
  readonly stage: 'T4' | 'T5';
  readonly decisionId: string;
}

export interface DetachStopRequest {
  readonly binding: DetachBinding;
  readonly assignment: DetachAssignment;
  readonly stopOperationId: string;
}

export type DetachPhase =
  | 'accepted'
  | 'reserved'
  | 'launch_pending'
  | 'started'
  | 'taken_over'
  | 'unverifiable'
  | 'stop_pending_verification'
  | 'stopped'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'decision_execution_unverified';

interface JournalEntry {
  readonly event: DetachEvent;
  readonly sealed: boolean;
}

interface DecisionTransition extends RecordedDetachDecision {
  readonly applied: boolean;
}

interface VerifiedStopProof {
  readonly stopOperationId: string;
  readonly dispatchId: string;
  readonly nodeId: string;
  readonly pgid: number;
  readonly controlEpoch: number;
  readonly abortedAt: string;
  readonly verifiedZeroOrphans: true;
  readonly sentinelPipeClosed: true;
  readonly survivingOrphanCount: 0;
}

interface StopState {
  readonly operationId: string;
  readonly requestedAt: string;
  readonly verifiedAt: string | null;
  readonly proof: VerifiedStopProof | null;
}

interface SessionRecord {
  readonly version: number;
  readonly binding: DetachBinding;
  readonly receipt: DetachReceipt;
  readonly assignment: DetachAssignment | null;
  readonly launchRequestedAt: string | null;
  readonly startedAt: string | null;
  readonly pgid: number | null;
  readonly takenOverAt: string | null;
  readonly lastConfirmedSeq: number;
  readonly lastConfirmedAt: string | null;
  readonly verificationIssue: string | null;
  readonly stop: StopState | null;
  readonly outputSealed: boolean;
  readonly result: Extract<DetachEvent, { type: 'exited' }> | null;
  readonly decisions: readonly DecisionTransition[];
}

export interface DetachSessionView {
  readonly receipt: DetachReceipt;
  readonly assignment: DetachAssignment | null;
  readonly phase: DetachPhase;
  readonly startedAt: string | null;
  readonly takenOverAt: string | null;
  readonly lastConfirmedSeq: number;
  readonly recoveryKey?: string;
  readonly lastConfirmedAt: string | null;
  readonly verificationIssue: string | null;
  readonly stop: StopState | null;
  readonly result: SessionRecord['result'];
  readonly decisions: readonly DecisionTransition[];
  readonly progress: readonly OutputEvent[];
  readonly autoRedispatchForbidden: true;
}

export interface Ip01DetachOptions {
  store: SqliteIp01DetachStore;
  /** Called at most once after a durable launch marker. Use binding.operationId as dispatchId. */
  launch: (binding: DetachBinding, assignment: DetachAssignment) => Promise<unknown>;
  read: (assignment: DetachAssignment, operationId: string, afterSeq: number) => Promise<DetachedRunnerRead>;
  /** Out-of-loop control ingress. Return a scoped terminal receipt or leave verification pending. */
  stopThroughControl: (request: DetachStopRequest) => Promise<unknown>;
  now?: () => number;
  pollIntervalMs?: number;
}

function decodeRecord(json: unknown): SessionRecord {
  if (typeof json !== 'string') throw new Error('Detached session record is missing.');
  return JSON.parse(json) as SessionRecord;
}

function sameAuthorization(left: DetachBinding, right: DetachBinding): boolean {
  return left.tenantId === right.tenantId && left.projectId === right.projectId && left.actorId === right.actorId &&
    left.sourceId === right.sourceId && left.sourceRevision === right.sourceRevision &&
    left.authorizationId === right.authorizationId && left.recoveryKey === right.recoveryKey && left.controlEpoch === right.controlEpoch;
}

/** Use a dedicated file on the runtime's persistent local volume. */
export class SqliteIp01DetachStore {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    if (!isAbsolute(filename)) throw new Error('Detached sessions require an absolute persistent path.');
    this.db = new DatabaseSync(filename, { timeout: 2_000 });
    try {
      this.db.exec(`
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS detach_sessions (
          operation_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
          request_key TEXT NOT NULL, authorization_id TEXT NOT NULL, version INTEGER NOT NULL,
          snapshot TEXT NOT NULL,
          UNIQUE (tenant_id, actor_id, request_key), UNIQUE (tenant_id, authorization_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS detach_session_events (
          operation_id TEXT NOT NULL REFERENCES detach_sessions(operation_id), seq INTEGER NOT NULL,
          event TEXT NOT NULL, output INTEGER NOT NULL, sealed INTEGER NOT NULL,
          PRIMARY KEY (operation_id, seq)
        ) STRICT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  create(record: SessionRecord): DetachReceipt {
    const binding = record.binding;
    const result = this.db.prepare(`
      INSERT INTO detach_sessions VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(binding.operationId, binding.tenantId, binding.actorId, binding.idempotencyKey,
      binding.authorizationId, record.version, JSON.stringify(record));
    if (result.changes === 1) return record.receipt;
    const matches = this.db.prepare(`
      SELECT snapshot FROM detach_sessions
      WHERE operation_id = ? OR (tenant_id = ? AND actor_id = ? AND request_key = ?)
        OR (tenant_id = ? AND authorization_id = ?)
    `).all(binding.operationId, binding.tenantId, binding.actorId, binding.idempotencyKey,
      binding.tenantId, binding.authorizationId);
    const existing = matches.length === 1 ? decodeRecord(matches[0]!.snapshot) : null;
    if (!existing || !sameAuthorization(existing.binding, binding)) {
      throw new Error('Formal submission conflicts with a previous operation or authorization.');
    }
    return existing.receipt;
  }

  find(operationId: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT snapshot FROM detach_sessions WHERE operation_id = ?').get(operationId);
    return row && decodeRecord(row.snapshot);
  }

  get(operationId: string): SessionRecord {
    const record = this.find(operationId);
    if (!record) throw new Error('Detached session record is missing.');
    return record;
  }

  all(): SessionRecord[] {
    return this.db.prepare('SELECT snapshot FROM detach_sessions').all().map((row) => decodeRecord(row.snapshot));
  }

  output(operationId: string, afterSeq: number, sealed: boolean): OutputEvent[] {
    return this.db.prepare(`
      SELECT event FROM detach_session_events WHERE operation_id = ? AND seq <= ?
        AND output = 1 AND sealed = ? ORDER BY seq
    `).all(operationId, afterSeq, sealed ? 1 : 0)
      .map((row) => JSON.parse(String(row.event)) as OutputEvent);
  }

  replace(next: SessionRecord, events: readonly JournalEntry[]): boolean {
    const version = next.version + 1;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { changes } = this.db.prepare(`
        UPDATE detach_sessions SET version = ?, snapshot = ? WHERE operation_id = ? AND version = ?
      `).run(version, JSON.stringify({ ...next, version }), next.binding.operationId, next.version);
      if (changes === 1 && events.length > 0) {
        const key = next.binding.recoveryKey ? parseIp01RecoveryKey(next.binding.recoveryKey) : undefined;
        const prior = key && events[0]!.event.seq > 1 ? this.db.prepare(`
          SELECT event FROM detach_session_events WHERE operation_id = ? AND seq = ?
        `).get(next.binding.operationId, events[0]!.event.seq - 1) : undefined;
        const previous = prior ? (JSON.parse(String(prior.event)) as { recoveryKey?: string }).recoveryKey : undefined;
        let sequence: T5SequenceKey | null = null;
        if (previous) {
          const parsed = parseIp01RecoveryKey(previous);
          if (parsed.kind !== 'T5.sequence') throw new Error('Invalid prior IP01 sequence');
          sequence = parsed;
        }
        const insert = this.db.prepare('INSERT INTO detach_session_events VALUES (?, ?, ?, ?, ?)');
        for (const { event, sealed } of events) {
          const output = event.type === 'stdout' || event.type === 'stderr';
          if (key?.kind === 'T5.attempt') {
            sequence = nextIp01Sequence(key, sequence);
            if (sequence.sequence !== event.seq) throw new Error('IP01 journal recovery key is discontinuous');
          }
          insert.run(event.dispatchId, event.seq,
            JSON.stringify(sequence ? { ...event, recoveryKey: encodeIp01RecoveryKey(sequence) } : event),
            output ? 1 : 0, sealed ? 1 : 0);
        }
      }
      this.db.exec('COMMIT');
      return changes === 1;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

function decisionFrozen(record: SessionRecord): boolean {
  return record.decisions.some((decision) => !decision.applied);
}

function phaseOf(record: SessionRecord): DetachPhase {
  if (record.stop) return record.stop.verifiedAt ? 'stopped' : 'stop_pending_verification';
  if (decisionFrozen(record)) return 'decision_execution_unverified';
  if (record.result?.status === 'aborted') return 'stop_pending_verification';
  if (record.result) return record.result.status;
  if (record.verificationIssue) return 'unverifiable';
  if (record.takenOverAt) return 'taken_over';
  if (record.startedAt) return 'started';
  if (record.launchRequestedAt) return 'launch_pending';
  return record.assignment ? 'reserved' : 'accepted';
}

function matchDecision(left: RecordedDetachDecision, right: RecordedDetachDecision): boolean {
  return left.stage === right.stage && left.decisionId === right.decisionId;
}

function reduceEvents(record: SessionRecord, read: DetachedRunnerRead): {
  record: SessionRecord; entries: JournalEntry[];
} {
  const rejectEvidence = (verificationIssue: string) => ({
    record: { ...record, verificationIssue }, entries: [],
  });
  if (read.state === 'unverifiable') return rejectEvidence(read.reason);
  let next = { ...record, verificationIssue: null as string | null };
  const entries: JournalEntry[] = [];
  for (const event of read.events) {
    if (!isDetachedRunnerEvent(event) || event.dispatchId !== next.binding.operationId ||
        event.seq !== next.lastConfirmedSeq + 1 ||
        (next.result && event.type !== 'stdout' && event.type !== 'stderr') ||
        (event.seq === 1) !== (event.type === 'started') ||
        (event.type === 'taken_over' && event.seq !== 2) ||
        (event.seq === 2 && event.type !== 'taken_over' && event.type !== 'abort_requested') ||
        (event.type === 'started' && event.controlEpoch !== next.binding.controlEpoch) ||
        (event.type === 'exited' && read.state !== 'terminal')) return rejectEvidence('journal_sequence_gap');
    if (event.type === 'started') next = { ...next, startedAt: event.ts, pgid: event.pgid };
    if (event.type === 'taken_over') next = { ...next, takenOverAt: event.ts };
    if (event.type === 'abort_requested') next = { ...next, outputSealed: true };
    if (event.type === 'exited') next = { ...next, result: event, outputSealed: true };
    entries.push({ event, sealed: next.outputSealed });
    next = { ...next, lastConfirmedSeq: event.seq, lastConfirmedAt: event.ts };
  }
  if (read.state === 'terminal' && !next.result) return rejectEvidence('terminal_evidence_missing');
  return { record: next, entries };
}

function journalClosed(record: SessionRecord): boolean {
  const proof = record.result?.orphanProof;
  return Boolean(proof?.verifiedZeroOrphans && proof.sentinelPipeClosed &&
    proof.survivingOrphanCount === 0 && Array.isArray(proof.survivingPids) && proof.survivingPids.length === 0);
}

/** Owns formal execution independently of HTTP requests, UI subscriptions and ordinary chat. */
export class Ip01DetachSessionManager {
  private readonly listeners = new Map<string, Set<(view: DetachSessionView) => void>>();
  private readonly watches = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly polls = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private disposed = false;

  constructor(private readonly options: Ip01DetachOptions) {
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = Math.max(options.pollIntervalMs ?? 250, 10);
  }

  submit(binding: DetachBinding): DetachReceipt {
    if (![binding.tenantId, binding.actorId, binding.idempotencyKey, binding.sourceId,
          binding.sourceRevision, binding.authorizationId].every((value) => typeof value === 'string' && value.trim()) ||
        !/^[A-Za-z0-9._:-]{8,128}$/.test(binding.operationId) ||
        !Number.isSafeInteger(binding.controlEpoch) || binding.controlEpoch < 0) {
      throw new Error('Formal submission requires a stable operation, source revision and authorization.');
    }
    return this.options.store.create({
      version: 0, binding: { ...binding }, receipt: { operationId: binding.operationId, acceptedAt: this.timestamp() },
      assignment: null, launchRequestedAt: null, startedAt: null, pgid: null, takenOverAt: null,
      lastConfirmedSeq: 0, lastConfirmedAt: null, verificationIssue: null,
      stop: null, outputSealed: false, result: null, decisions: [],
    });
  }

  reserve(operationId: string, assignment: DetachAssignment): void {
    if (!assignment.nodeId || assignment.nodeId.trim() !== assignment.nodeId ||
        !Number.isSafeInteger(assignment.leaseExpiresAt)) throw new Error('Invalid original runner assignment.');
    const endpoint = new URL(assignment.endpointUrl);
    if ((endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') || endpoint.username || endpoint.password) {
      throw new Error('Invalid original runner endpoint.');
    }
    this.update(operationId, (record) => {
      const previous = record.assignment;
      if (previous) {
        if (previous.nodeId !== assignment.nodeId || previous.endpointUrl !== endpoint.origin ||
            previous.leaseExpiresAt !== assignment.leaseExpiresAt) {
          throw new Error('The original runner assignment is immutable.');
        }
        return record;
      }
      if (record.stop || decisionFrozen(record)) return record;
      if (assignment.leaseExpiresAt <= this.now()) throw new Error('The original runner lease has expired.');
      return { ...record, assignment: { ...assignment, endpointUrl: endpoint.origin } };
    });
  }

  async start(operationId: string): Promise<void> {
    if (this.disposed) return;
    const reserved = this.update(operationId, (record) => {
      if (!record.assignment || record.launchRequestedAt || record.stop || decisionFrozen(record)) return record;
      const expired = this.now() >= record.assignment.leaseExpiresAt;
      return {
        ...record, launchRequestedAt: this.timestamp(),
        verificationIssue: expired ? 'lease_expired' : null,
      };
    });
    if (!reserved || !reserved.assignment || reserved.verificationIssue) return;
    this.watch(operationId);
    const current = this.options.store.get(operationId);
    if (this.disposed || current.stop || decisionFrozen(current)) return;
    try {
      await this.options.launch(reserved.binding, reserved.assignment);
    } catch {
      // The attempt may already exist. Only the original journal can establish its state.
      if (!this.disposed) this.update(operationId, (record) => record.takenOverAt || record.result
        ? record : { ...record, verificationIssue: 'launch_acknowledgement_unverified' });
    }
  }

  /** Invoke on runtime startup after reconciling authoritative recorded decisions. */
  resume(): void {
    if (this.disposed) return;
    for (const record of this.options.store.all()) {
      if (record.launchRequestedAt && !journalClosed(record)) this.watch(record.binding.operationId);
    }
  }

  poll(operationId: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const current = this.polls.get(operationId);
    if (current) return current;
    const pending = this.readOriginal(operationId).finally(() => this.polls.delete(operationId));
    this.polls.set(operationId, pending);
    return pending;
  }

  view(operationId: string): DetachSessionView {
    const record = this.options.store.get(operationId);
    return {
      receipt: record.receipt, assignment: record.assignment, phase: phaseOf(record),
      recoveryKey: record.binding.recoveryKey,
      startedAt: record.startedAt, takenOverAt: record.takenOverAt,
      lastConfirmedSeq: record.lastConfirmedSeq, lastConfirmedAt: record.lastConfirmedAt,
      verificationIssue: record.verificationIssue, stop: record.stop,
      result: record.result, decisions: record.decisions,
      progress: this.options.store.output(operationId, record.lastConfirmedSeq, false),
      autoRedispatchForbidden: true,
    };
  }

  readLateOutput(operationId: string): readonly OutputEvent[] {
    const record = this.options.store.get(operationId);
    return this.options.store.output(operationId, record.lastConfirmedSeq, true);
  }

  subscribe(operationId: string, listener: (view: DetachSessionView) => void): () => void {
    listener(this.view(operationId));
    const listeners = this.listeners.get(operationId) ?? new Set();
    this.listeners.set(operationId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.listeners.get(operationId) === listeners) this.listeners.delete(operationId);
    };
  }

  closePage(page: { kind: 'formal'; unsubscribe: () => void } | { kind: 'chat'; cleanup: () => void }): void {
    if (page.kind === 'formal') page.unsubscribe();
    else page.cleanup();
  }

  private readonly stopRequests = new Map<string, Promise<void>>();

  async stop(operationId: string, stopOperationId: string): Promise<void> {
    if (this.disposed) return;
    if (!stopOperationId.trim() || operationId === stopOperationId) {
      throw new Error('Control stop requires its own stable operation ID.');
    }
    this.update(operationId, (record) => {
      if (record.stop || record.result?.status === 'completed' || record.result?.status === 'failed') return record;
      return {
        ...record, outputSealed: true,
        stop: { operationId: stopOperationId, requestedAt: this.timestamp(), verifiedAt: null, proof: null },
      };
    });
    const pending = this.options.store.get(operationId);
    if (!pending.assignment || pending.stop?.operationId !== stopOperationId || pending.stop.verifiedAt) return;
    const outstanding = this.stopRequests.get(operationId);
    if (outstanding) return outstanding;
    const request = { binding: pending.binding, assignment: pending.assignment, stopOperationId };
    const attempt = (async () => {
      try {
        const receipt = await this.options.stopThroughControl(request);
        if (!this.disposed) this.acceptStopReceipt(operationId, receipt);
      } catch {
        // A retry of the same stop ID can re-read the original Runner receipt.
      }
    })();
    this.stopRequests.set(operationId, attempt);
    try { await attempt; } finally { this.stopRequests.delete(operationId); }
  }

  /** Trusted P-ctrl ingress may deliver the original terminal receipt asynchronously. */
  acceptStopReceipt(operationId: string, proof: unknown): void {
    if (!proof || typeof proof !== 'object') return;
    const receipt = proof as Record<string, unknown>;
    this.update(operationId, (record) => {
      if (!record.stop || !record.assignment || record.stop.verifiedAt || receipt.ok !== true ||
          receipt.stopOperationId !== record.stop.operationId ||
          receipt.dispatchId !== operationId || receipt.nodeId !== record.assignment.nodeId ||
          typeof receipt.pgid !== 'number' || !Number.isSafeInteger(receipt.pgid) || receipt.pgid < 1 ||
          (record.pgid !== null && receipt.pgid !== record.pgid) ||
          receipt.status !== 'aborted' || receipt.verifiedZeroOrphans !== true ||
          receipt.sentinelPipeClosed !== true || receipt.survivingOrphanCount !== 0 ||
          !Array.isArray(receipt.survivingPids) || receipt.survivingPids.length !== 0 ||
          typeof receipt.controlEpoch !== 'number' || !Number.isSafeInteger(receipt.controlEpoch) ||
          receipt.controlEpoch < record.binding.controlEpoch ||
          typeof receipt.abortedAt !== 'string' || !Number.isFinite(Date.parse(receipt.abortedAt)) ||
          Date.parse(receipt.abortedAt) < Date.parse(record.stop.requestedAt)) return record;
      const proof: VerifiedStopProof = {
        stopOperationId: record.stop.operationId, dispatchId: operationId, nodeId: record.assignment.nodeId,
        pgid: receipt.pgid, controlEpoch: receipt.controlEpoch, abortedAt: receipt.abortedAt,
        verifiedZeroOrphans: true, sentinelPipeClosed: true, survivingOrphanCount: 0,
      };
      return { ...record, stop: { ...record.stop, verifiedAt: receipt.abortedAt, proof } };
    });
  }

  /** Use only on the live commit path once the authoritative decision is durable. */
  async applyRecordedDecision(
    operationId: string, decision: RecordedDetachDecision, apply: () => Promise<boolean>,
  ): Promise<void> {
    if (this.disposed) return;
    const pending = this.update(operationId, (record) =>
      decisionFrozen(record) || record.decisions.some((entry) => matchDecision(entry, decision))
        ? record : { ...record, decisions: [...record.decisions, { ...decision, applied: false }] });
    if (!pending) return;
    let applied: boolean;
    try {
      applied = await apply();
    } catch {
      return; // A cross-store interruption must never turn into another invocation.
    }
    if (!applied || this.disposed) return;
    this.update(operationId, (record) => ({
      ...record, decisions: record.decisions.map((entry) =>
        matchDecision(entry, decision) ? { ...entry, applied: true } : entry),
    }));
  }

  /** Startup/replay hook for the gap after decision commit and before its execution-side marker. */
  reconcileRecordedDecision(operationId: string, decision: RecordedDetachDecision): void {
    this.update(operationId, (record) => record.decisions.some((entry) => matchDecision(entry, decision))
      ? record : { ...record, decisions: [...record.decisions, { ...decision, applied: false }] });
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.watches.values()) clearTimeout(timer);
    this.watches.clear();
    this.listeners.clear();
  }

  private timestamp(): string { return new Date(this.now()).toISOString(); }

  private update(operationId: string, change: (record: SessionRecord) => SessionRecord): SessionRecord | null {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = this.options.store.get(operationId);
      const next = change(current);
      if (current === next) return null;
      if (this.options.store.replace(next, [])) {
        this.publish(operationId);
        return next;
      }
    }
    throw new Error('Detached session changed concurrently.');
  }

  private async readOriginal(operationId: string): Promise<void> {
    const previous = this.options.store.get(operationId);
    if (!previous.assignment || !previous.launchRequestedAt || journalClosed(previous)) return;
    let read: DetachedRunnerRead = { state: 'unverifiable', reason: 'lease_expired', events: [] };
    if (this.now() < previous.assignment.leaseExpiresAt) {
      try {
        read = await this.options.read(previous.assignment, operationId, previous.lastConfirmedSeq);
      } catch {
        read = { state: 'unverifiable', reason: 'original_node_unavailable', events: [] };
      }
      if (this.now() >= previous.assignment.leaseExpiresAt) {
        read = { state: 'unverifiable', reason: 'lease_expired', events: [] };
      }
    }
    if (this.disposed) return;
    const { record, entries } = reduceEvents(previous, read);
    if (entries.length === 0 && record.verificationIssue === previous.verificationIssue) return;
    if (this.options.store.replace(record, entries)) this.publish(operationId);
  }

  private watch(operationId: string): void {
    if (this.disposed || this.watches.has(operationId)) return;
    const timer = setTimeout(() => {
      void this.poll(operationId).catch(() => {}).finally(() => {
        this.watches.delete(operationId);
        if (this.disposed) return;
        try {
          const record = this.options.store.get(operationId);
          if (journalClosed(record) || record.verificationIssue === 'lease_expired') return;
        } catch {
          // Retain the watch across transient store failures without granting another attempt.
        }
        this.watch(operationId);
      });
    }, this.pollIntervalMs);
    timer.unref();
    this.watches.set(operationId, timer);
  }

  private publish(operationId: string): void {
    const listeners = this.listeners.get(operationId);
    if (!listeners?.size) return;
    const view = this.view(operationId);
    for (const listener of listeners) {
      try {
        listener(view);
      } catch {
        // Subscription failures are isolated from the committed execution state.
      }
    }
  }
}
