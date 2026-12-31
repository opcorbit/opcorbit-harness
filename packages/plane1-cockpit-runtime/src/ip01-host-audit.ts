/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { IP01_INTERNAL_MODE, IP01_INTERNAL_NOTICE, IP01_VIEWS } from './client-types.ts';

export { IP01_INTERNAL_MODE, IP01_INTERNAL_NOTICE };
export const IP01_AUDIT_FILE = 'ip01-host-audit.jsonl';

const freezeFile = 'ip01-audit-frozen';
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const call = z.strictObject({ channel: identifier, callId: identifier });
const plan = z.strictObject({
  attemptId: identifier,
  expectedCalls: z.array(z.strictObject({ channel: z.literal('offline-stub'), callId: identifier })),
  expectedRejections: z.array(identifier),
});
const fields = z.strictObject({
  attemptId: identifier,
  bootGeneration: z.number().int().nonnegative(),
  mode: z.literal(IP01_INTERNAL_MODE),
  notice: z.literal(IP01_INTERNAL_NOTICE),
  retryInterceptionSupported: z.literal(false),
  externalCustomerDeliveryBlocked: z.literal(true),
  at: z.iso.datetime(),
});

const readonlyEntry = fields.extend({ type: z.literal('readonly_entered'), reason: identifier });
const hostEvents = [
  fields.extend({ type: z.literal('cold_open_handshake') }),
  fields.extend({ type: z.literal('role_verified'), role: z.enum(['owner', 'reviewer']) }),
  fields.extend({ type: z.literal('role_rejected'), reason: identifier }),
  readonlyEntry,
  fields.extend({ type: z.literal('refresh_suppressed'), phase: z.enum(['startup', 'explicit']) }),
  fields.extend({ type: z.literal('channel_rejected'), reason: identifier }),
  fields.extend({ type: z.literal('reconnect_checked') }),
  fields.extend({ type: z.literal('view_switched'), view: z.enum(IP01_VIEWS) }),
] as const;

const event = z.discriminatedUnion('type', [
  fields.extend({ type: z.literal('host_start'), state: z.enum(['ready', 'readonly_pending_verification']), reason: identifier.nullable() }),
  fields.extend({ type: z.literal('host_stop') }),
  fields.extend({ type: z.literal('group_open'), expectedCalls: plan.shape.expectedCalls, expectedRejections: plan.shape.expectedRejections }),
  fields.extend({ type: z.literal('call_observed'), call }),
  fields.extend({ type: z.literal('rejection_recorded'), rejectionId: identifier }),
  fields.extend({ type: z.literal('observation_closed') }),
  fields.extend({ type: z.literal('group_verified') }),
  fields.extend({ type: z.literal('host_frozen'), reason: identifier }),
  ...hostEvents,
]);

export type Ip01ObservedCall = Readonly<z.infer<typeof call>>;
export type Ip01AuditEvent = Readonly<z.infer<typeof event>>;
export type Ip01AuditObserver = (event: Ip01AuditEvent) => void;
export interface Ip01AuditPlan {
  readonly attemptId: string;
  readonly expectedCalls: readonly { readonly channel: 'offline-stub'; readonly callId: string }[];
  readonly expectedRejections: readonly string[];
}

export interface Ip01AuditReport {
  readonly integrity: 'unrecorded' | 'pending' | 'verified' | 'failed';
  readonly observedCalls: number | null;
  readonly calls: readonly Ip01ObservedCall[];
  readonly recordedRejections: readonly string[];
}

export interface Ip01AuditInspection {
  readonly records: readonly Ip01AuditEvent[];
  readonly complete: boolean;
}

export interface Ip01CallObserver {
  observeCall(call: Ip01ObservedCall): void;
  close(): void;
  invalidate(): never;
}

export interface Ip01RejectionRecorder {
  recordRejection(rejectionId: string): void;
}

export interface Ip01AuditGroup {
  readonly observer: Ip01CallObserver;
  readonly recorder: Ip01RejectionRecorder;
  finish(): Ip01AuditReport;
}

export type Ip01HostEvent = Readonly<z.infer<(typeof hostEvents)[number]>>;
export type Ip01HostEventInput = EventInput<Ip01HostEvent>;

type EventInput<T = Ip01AuditEvent> = T extends Ip01AuditEvent
  ? Omit<T, keyof z.infer<typeof fields>>
  : never;

interface GroupState {
  readonly plan: Ip01AuditPlan;
  readonly bootGeneration: number;
  readonly calls: Ip01ObservedCall[];
  readonly rejections: string[];
  closed: boolean;
  verified: boolean;
  failed: boolean;
}

function matchesPlan(group: GroupState): boolean {
  return group.calls.length === group.plan.expectedCalls.length &&
    group.plan.expectedCalls.every((expected, index) =>
      group.calls[index]?.channel === expected.channel && group.calls[index]?.callId === expected.callId) &&
    group.rejections.length === group.plan.expectedRejections.length &&
    group.plan.expectedRejections.every((expected) => group.rejections.includes(expected));
}

function groupReport(group: GroupState | undefined): Ip01AuditReport {
  if (!group) return { integrity: 'unrecorded', observedCalls: null, calls: [], recordedRejections: [] };
  return {
    integrity: group.failed ? 'failed' : group.verified ? 'verified' : 'pending',
    observedCalls: group.closed ? group.calls.length : null,
    calls: group.calls,
    recordedRejections: group.rejections,
  };
}

function hasCleanBootHistory(records: readonly Ip01AuditEvent[], previousBoot: number): boolean {
  let maxBootGeneration = 0;
  let readyBoot: { attemptId: string; generation: number; stopped: boolean } | undefined;
  const starts = new Map<string, number>();
  const stops = new Set<string>();
  for (const record of records) {
    const { bootGeneration, attemptId } = record;
    if (bootGeneration < maxBootGeneration) return false;
    maxBootGeneration = bootGeneration;
    if (record.type === 'host_start') {
      if (starts.has(attemptId)) return false;
      starts.set(attemptId, bootGeneration);
      if (record.state === 'ready') {
        if (record.reason !== null || bootGeneration !== (readyBoot?.generation ?? 0) + 1 ||
            (readyBoot && !readyBoot.stopped)) return false;
        readyBoot = { attemptId, generation: bootGeneration, stopped: false };
      }
    }
    if (bootGeneration !== (readyBoot?.generation ?? 0)) return false;
    if (['role_verified', 'refresh_suppressed', 'view_switched', 'channel_rejected'].includes(record.type) &&
        (!readyBoot || readyBoot.stopped)) return false;
    if (record.type === 'host_stop') {
      if (starts.get(attemptId) !== bootGeneration || stops.has(attemptId)) return false;
      stops.add(attemptId);
      if (readyBoot?.attemptId === attemptId) readyBoot.stopped = true;
    }
  }
  return maxBootGeneration === previousBoot && (previousBoot === 0 || readyBoot?.stopped === true);
}

class AuditObserverError extends Error {}

export class Ip01HostAudit {
  readonly #file: string;
  readonly #freezePath: string;
  readonly #fileIdentity: { readonly dev: bigint; readonly ino: bigint };
  readonly #observers = new Set<Ip01AuditObserver>();
  #freezeReason: string | null = null;
  #active: { readonly attemptId: string; readonly bootGeneration: number } | null = null;

  constructor(root: string, requireExisting: boolean, private readonly onFreeze?: () => void) {
    this.#file = path.join(root, IP01_AUDIT_FILE);
    this.#freezePath = path.join(root, freezeFile);
    try {
      const create = requireExisting ? 0 : fs.constants.O_CREAT;
      const fd = fs.openSync(this.#file, fs.constants.O_WRONLY | fs.constants.O_APPEND |
        fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | create, 0o600);
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) throw new Error('invalid audit file');
        this.#fileIdentity = { dev: stat.dev, ino: stat.ino };
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const dir = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try {
        fs.fsyncSync(dir);
      } finally {
        fs.closeSync(dir);
      }
    } catch {
      throw new Error('IP01 host audit cannot be opened for durable append');
    }
  }

  get frozen(): boolean {
    return this.#freezeReason !== null;
  }

  #withFile<T>(flags: number, callback: (fd: number) => T): T {
    const fd = fs.openSync(this.#file, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const { dev, ino, nlink } = fs.fstatSync(fd, { bigint: true });
      if (dev !== this.#fileIdentity.dev || ino !== this.#fileIdentity.ino || nlink !== 1n) {
        throw new Error('IP01 audit file identity changed');
      }
      return callback(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  observeEvents(observer: Ip01AuditObserver): () => void {
    this.#observers.add(observer);
    return () => { this.#observers.delete(observer); };
  }

  #append(bootGeneration: number, attemptId: string, input: EventInput, observe = true): void {
    const record = event.parse({
      ...input,
      bootGeneration,
      attemptId,
      mode: IP01_INTERNAL_MODE,
      notice: IP01_INTERNAL_NOTICE,
      retryInterceptionSupported: false,
      externalCustomerDeliveryBlocked: true,
      at: new Date().toISOString(),
    });
    const bytes = Buffer.from(JSON.stringify(record) + '\n');
    if (observe) {
      try {
        for (const observer of this.#observers) observer(Object.freeze(record));
      } catch {
        throw new AuditObserverError('IP01 audit observer failed');
      }
    }
    this.#withFile(fs.constants.O_WRONLY | fs.constants.O_APPEND, (fd) => {
      if (fs.writeSync(fd, bytes) !== bytes.length) throw new Error('IP01 audit partial write');
      fs.fsyncSync(fd);
    });
  }

  inspect(): Ip01AuditInspection {
    const records: Ip01AuditEvent[] = [];
    try {
      const contents = this.#withFile(fs.constants.O_RDONLY, (fd) => fs.readFileSync(fd, 'utf8'));
      const lines = contents.split('\n');
      const tail = lines.pop();
      for (const line of lines) records.push(event.parse(JSON.parse(line)));
      return { records, complete: tail === '' };
    } catch {
      return { records, complete: false };
    }
  }

  records(): readonly Ip01AuditEvent[] {
    const { records, complete } = this.inspect();
    if (!complete) throw new Error('IP01 audit cannot be read in full');
    return records;
  }

  #reconcile(records = this.records()): Map<string, GroupState> {
    const groups = new Map<string, GroupState>();
    for (const record of records) {
      const group = groups.get(record.attemptId);
      if (record.type === 'group_open') {
        if (group) throw new Error('IP01 audit duplicate group');
        groups.set(record.attemptId, {
          plan: record, bootGeneration: record.bootGeneration,
          calls: [], rejections: [], closed: false, verified: false, failed: false,
        });
        continue;
      }
      if (record.type === 'host_start' || record.type === 'host_stop' ||
        record.type === 'cold_open_handshake' || record.type === 'role_verified' ||
        record.type === 'role_rejected' || record.type === 'readonly_entered' ||
        record.type === 'refresh_suppressed' || record.type === 'channel_rejected' ||
        record.type === 'reconnect_checked' || record.type === 'view_switched') continue;
      if (record.type === 'host_frozen') {
        if (group) group.failed = true;
        continue;
      }
      if (!group || group.bootGeneration !== record.bootGeneration) {
        throw new Error('IP01 audit group missing or out of generation');
      }
      switch (record.type) {
        case 'call_observed':
          if (group.closed) group.failed = true;
          group.calls.push(record.call);
          break;
        case 'rejection_recorded':
          if (group.verified) group.failed = true;
          group.rejections.push(record.rejectionId);
          break;
        case 'observation_closed':
          if (group.closed) group.failed = true;
          group.closed = true;
          break;
        case 'group_verified':
          if (!group.closed || group.verified || !matchesPlan(group)) group.failed = true;
          group.verified = true;
          break;
      }
    }
    return groups;
  }

  // Run only under the deployment lease. Another host may be recording a live group.
  recover(previousBoot: number): boolean {
    try {
      const records = this.records();
      if (!hasCleanBootHistory(records, previousBoot) || fs.existsSync(this.#freezePath) ||
        records.some((record) => record.type === 'host_frozen')
        || [...this.#reconcile(records).values()].some((group) => !group.verified || group.failed)) {
        this.#freezeReason = 'audit_integrity_unverified';
      }
    } catch {
      this.#freezeReason = 'audit_integrity_unverified';
    }
    return !this.frozen;
  }

  recordStart(
    bootGeneration: number,
    attemptId: string,
    state: 'ready' | 'readonly_pending_verification',
    reason: string | null,
  ): void {
    try {
      this.#append(bootGeneration, attemptId, { type: 'host_start', state, reason });
    } catch (error) {
      this.#freeze(bootGeneration, attemptId, error instanceof AuditObserverError ? 'observer_unavailable' : 'audit_write_failed');
    }
  }

  recordHostEvent(bootGeneration: number, attemptId: string, input: Ip01HostEventInput): void {
    try {
      this.#append(bootGeneration, attemptId, input);
    } catch (error) {
      this.#freeze(bootGeneration, attemptId, error instanceof AuditObserverError ? 'observer_unavailable' : 'audit_write_failed');
    }
  }

  recordStop(bootGeneration: number, attemptId: string): void {
    if (this.#active && !this.frozen) {
      try {
        this.#freeze(this.#active.bootGeneration, this.#active.attemptId, 'observation_interrupted');
      } catch {
        // The unfinished group remains available for verification after stopping.
      }
    }
    try {
      this.#append(bootGeneration, attemptId, { type: 'host_stop' });
    } catch (error) {
      this.#freeze(bootGeneration, attemptId, error instanceof AuditObserverError ? 'observer_unavailable' : 'audit_write_failed');
    }
  }

  #freeze(bootGeneration: number, attemptId: string, reason: string): never {
    const firstFreeze = this.#freezeReason === null;
    this.#freezeReason ??= reason;
    if (firstFreeze) this.onFreeze?.();
    try {
      fs.writeFileSync(this.#freezePath, this.#freezeReason + '\n', { flag: 'wx', mode: 0o600, flush: true });
      const dir = fs.openSync(path.dirname(this.#freezePath), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try {
        fs.fsyncSync(dir);
      } finally {
        fs.closeSync(dir);
      }
    } catch {
      // An open group or the append below also leaves durable evidence of the freeze.
    }
    try {
      this.#append(bootGeneration, attemptId, { type: 'host_frozen', reason }, false);
    } catch {
      // Preserve the in-process freeze even when the volume no longer accepts writes.
    }
    throw new Error(`IP01 audit integrity failure: ${reason}`);
  }

  verifyReconciliation(
    bootGeneration: number,
    attemptId: string,
    expected: readonly Ip01HostAuditExpectation[],
    trace: readonly Ip01IndependentCallTrace[],
    emitted: readonly Ip01AuditEvent[],
    durableStart: number,
  ): readonly string[] {
    const durable = this.inspect();
    const validStart = Number.isSafeInteger(durableStart) && durableStart >= 0 && durableStart <= durable.records.length;
    let errors: readonly string[];
    try {
      errors = reconcileIp01HostAudit(expected, trace, emitted, {
        complete: durable.complete && validStart,
        records: validStart ? durable.records.slice(durableStart) : [],
      });
    } catch {
      errors = ['invalid_reconciliation_input'];
    }
    if (errors.length) {
      try {
        this.#freeze(bootGeneration, attemptId, 'reconciliation_failed');
      } catch {
        // The durable freeze has been attempted. Return the verification findings.
      }
    }
    return errors;
  }

  report(attemptId: string): Ip01AuditReport {
    const group = this.#reconcile().get(attemptId);
    if (group && this.frozen && !group.verified) group.failed = true;
    return groupReport(group);
  }

  beginGroup(bootGeneration: number, input: Ip01AuditPlan, assertCanStart: () => void): Ip01AuditGroup {
    assertCanStart();
    if (this.#active) throw new Error('IP01 already has an open audit group');
    const expected = plan.parse(input);
    const { attemptId, expectedCalls, expectedRejections } = expected;
    const fail = (reason: string): never => this.#freeze(bootGeneration, attemptId, reason);
    const persist = (record: EventInput) => {
      try {
        this.#append(bootGeneration, attemptId, record);
      } catch (error) {
        fail(error instanceof AuditObserverError ? 'observer_unavailable' : 'audit_write_failed');
      }
    };

    if (new Set(expectedCalls.map(({ callId }) => callId)).size !== expectedCalls.length
      || new Set(expectedRejections).size !== expectedRejections.length) {
      throw new Error('IP01 audit plan contains duplicate identifiers');
    }
    let groups: Map<string, GroupState>;
    try {
      groups = this.#reconcile();
    } catch {
      return fail('audit_read_failed');
    }
    if (groups.has(attemptId)) throw new Error('IP01 audit attempt is already recorded');
    if ([...groups.values()].some((group) => !group.verified || group.failed)) {
      return fail('audit_integrity_unverified');
    }
    persist({ type: 'group_open', expectedCalls, expectedRejections });
    this.#active = { attemptId, bootGeneration };
    let callCount = 0;
    const seenRejections = new Set<string>();
    let observerClosed = false;
    let finished = false;

    return Object.freeze({
      observer: Object.freeze({
        observeCall: (observed: Ip01ObservedCall) => {
          persist({ type: 'call_observed', call: observed });
          const next = expectedCalls[callCount++];
          if (observerClosed || next?.callId !== observed.callId || next.channel !== observed.channel) fail('unexpected_call');
          assertCanStart();
        },
        close: () => {
          assertCanStart();
          if (observerClosed) fail('observer_closed_twice');
          persist({ type: 'observation_closed' });
          observerClosed = true;
        },
        invalidate: () => fail('observer_unavailable'),
      }),
      recorder: Object.freeze({
        recordRejection: (rejectionId: string) => {
          if (finished || this.frozen || seenRejections.has(rejectionId) || !expectedRejections.includes(rejectionId)) {
            fail('unexpected_rejection');
          }
          persist({ type: 'rejection_recorded', rejectionId });
          if (rejectionId === 'P1_CHANNEL_REJECTED') persist({ type: 'channel_rejected', reason: rejectionId });
          seenRejections.add(rejectionId);
        },
      }),
      finish: () => {
        assertCanStart();
        if (finished) throw new Error('IP01 audit group already finished');
        let group: GroupState | undefined;
        try {
          group = this.#reconcile().get(attemptId);
        } catch {
          return fail('audit_read_failed');
        }
        if (!group?.closed || group.failed) return fail('observer_unavailable');
        if (group.calls.length !== expectedCalls.length) return fail('missing_call');
        if (!matchesPlan(group)) return fail('missing_rejection');
        persist({ type: 'group_verified' });
        finished = true;
        this.#active = null;
        try {
          const result = this.report(attemptId);
          if (result.integrity === 'verified') return result;
        } catch {
          return fail('audit_read_failed');
        }
        return fail('audit_integrity_unverified');
      },
    });
  }
}

type Ip01AuditEventAssertion = {
  [Type in Ip01AuditEvent['type']]: { readonly type: Type } &
    Partial<Omit<Extract<Ip01AuditEvent, { type: Type }>, 'type' | 'attemptId'>>
}[Ip01AuditEvent['type']];

export interface Ip01HostAuditExpectation {
  readonly attemptId: string;
  readonly calls: readonly Ip01ObservedCall[];
  readonly events: readonly (Ip01AuditEvent['type'] | Ip01AuditEventAssertion)[];
}

export interface Ip01IndependentCallTrace {
  readonly attemptId: string;
  readonly complete: boolean;
  readonly calls: readonly Ip01ObservedCall[];
}

/** Inputs cover a bounded run. Supply all emitted and durable records for that run. */
export function reconcileIp01HostAudit(
  expected: readonly Ip01HostAuditExpectation[],
  trace: readonly Ip01IndependentCallTrace[],
  emitted: readonly Ip01AuditEvent[],
  durable: Ip01AuditInspection,
): readonly string[] {
  const errors: string[] = [];
  const ids = new Set(expected.map(({ attemptId }) => attemptId));
  if (ids.size === 0 || ids.size !== expected.length) errors.push('invalid_expectation_set');
  if (!durable.complete) errors.push('durable_log_incomplete');
  if ([...trace, ...emitted, ...durable.records].some(({ attemptId }) => !ids.has(attemptId))) {
    errors.push('unexpected_attempt');
  }
  const canonical = (record: Ip01AuditEvent) => {
    const parsed = event.safeParse(record);
    return parsed.success ? JSON.stringify(parsed.data) : null;
  };
  const sent = emitted.map(canonical);
  const written = durable.records.map(canonical);
  if (sent.includes(null) || written.includes(null)) errors.push('invalid_event_payload');
  if (sent.length === written.length && sent.some((item, index) => item !== written[index]) &&
      JSON.stringify([...sent].sort()) === JSON.stringify([...written].sort())) {
    errors.push('durable_order_mismatch');
  }

  const expectedOrder = expected.map(({ attemptId }) => attemptId);
  const followsExpectedOrder = (events: readonly Ip01AuditEvent[]) => {
    const segments = events.filter((record, index) => record.attemptId !== events[index - 1]?.attemptId);
    return segments.length === expectedOrder.length && segments.every(
      ({ attemptId }, index) => attemptId === expectedOrder[index],
    );
  };
  if (!followsExpectedOrder(emitted)) errors.push('emitted_order_mismatch');
  if (!followsExpectedOrder(durable.records) && !errors.includes('durable_order_mismatch')) {
    errors.push('durable_order_mismatch');
  }

  const equalCalls = (left: readonly Ip01ObservedCall[], right: readonly Ip01ObservedCall[]) =>
    left.length === right.length && left.every(({ channel, callId }, index) =>
      channel === right[index]?.channel && callId === right[index]?.callId);
  for (const { attemptId, events, calls } of expected) {
    const observations = trace.filter((entry) => entry.attemptId === attemptId);
    const emissions = emitted.filter((entry) => entry.attemptId === attemptId);
    const records = durable.records.filter((entry) => entry.attemptId === attemptId);
    if (observations.length !== 1 || !observations[0]?.complete) {
      errors.push(`${attemptId}:trace_incomplete`);
    } else if (!equalCalls(calls, observations[0].calls)) {
      errors.push(`${attemptId}:call_mismatch`);
    }
    if (!equalCalls(calls, emissions.flatMap((entry) => entry.type === 'call_observed' ? [entry.call] : []))) {
      errors.push(`${attemptId}:observed_call_mismatch`);
    }
    const typeMatches = (record: Ip01AuditEvent, index: number) => {
      const assertion = events[index];
      return record.type === (typeof assertion === 'string' ? assertion : assertion?.type);
    };
    if (emissions.length !== events.length || !emissions.every(typeMatches)) {
      errors.push(`${attemptId}:emission_mismatch`);
    } else if (emissions.some((record, index) => {
      const assertion = events[index];
      if (typeof assertion !== 'object') return false;
      return Object.entries(assertion).some(([field, target]) => {
        const actual = (record as Record<string, unknown>)[field];
        if (field === 'call' && target && typeof target === 'object' && 'channel' in target) {
          return record.type !== 'call_observed' || record.call.channel !== target.channel ||
            !('callId' in target) || record.call.callId !== target.callId;
        }
        return JSON.stringify(actual) !== JSON.stringify(target);
      });
    })) {
      errors.push(`${attemptId}:payload_mismatch`);
    }
    if (records.length !== emissions.length || records.some((record, index) =>
      canonical(record) !== canonical(emissions[index]!))) {
      errors.push(`${attemptId}:durability_mismatch`);
    }
  }
  return errors;
}
