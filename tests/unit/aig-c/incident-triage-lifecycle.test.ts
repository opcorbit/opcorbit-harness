import { describe, expect, it } from 'vitest';
import {
  canSimulateIncidentRecurrence,
  createIncidentTriageState,
  getCurrentIncidentEvidence,
  reduceIncidentTriage,
  type TriageIncidentCard,
} from '@features/inbox/incident-triage-lifecycle';

const pgId = 'inc_pg_pool_cycle_1';
const sseId = 'inc_sse_stream_cycle_1';
const close = { type: 'close', incidentCycleId: pgId, operatorLabel: '合成值守员' } as const;
const fail = { type: 'new_failure', incidentCycleId: pgId } as const;
const recur = { type: 'recur', incidentCycleId: pgId } as const;

describe('US-152 local incident lifecycle', () => {
  it('invalidates only the failed row’s evidence and rejects the queued old close', () => {
    const initial = createIncidentTriageState();
    const [pg, sse] = initial.incidents;
    const failed = reduceIncidentTriage(initial, fail);
    const rejected = reduceIncidentTriage(failed, close);

    expect(rejected.incidents).toBe(failed.incidents);
    expect(rejected.incidents[1]).toBe(sse);
    expect(rejected.clock).toBe(failed.clock);
    expect(rejected.feedback?.message).toContain('NEW_FAILURE_BLOCKS_CLOSE');
    expect(rejected.incidents[0]).toMatchObject({
      status: 'closure_blocked_by_new_failure',
      mergedAlertCount: pg!.mergedAlertCount + 1,
      latestFailureAt: failed.clock,
      executionReceipt: pg!.executionReceipt,
      recoveryVerification: pg!.recoveryVerification,
      closure: null,
    });
    expect(getCurrentIncidentEvidence(rejected.incidents[0]!)).toEqual({
      executionReceipt: null,
      recoveryVerification: null,
    });
    expect(reduceIncidentTriage(rejected, fail)).toBe(rejected);
    expect(reduceIncidentTriage(rejected, recur)).toBe(rejected);
  });

  it.each([
    ['missing execution receipt', (incident: TriageIncidentCard) => ({ ...incident, executionReceipt: null })],
    ['blank execution receipt ID', (incident: TriageIncidentCard) => ({
      ...incident, executionReceipt: { ...incident.executionReceipt!, id: ' ' },
    })],
    ['execution receipt from before the last failure', (incident: TriageIncidentCard) => ({
      ...incident, executionReceipt: { ...incident.executionReceipt!, at: incident.latestFailureAt - 1 },
    })],
    ['missing recovery verification', (incident: TriageIncidentCard) => ({ ...incident, recoveryVerification: null })],
    ['recovery verification at the exact failure time', (incident: TriageIncidentCard) => ({
      ...incident, recoveryVerification: { ...incident.recoveryVerification!, at: incident.latestFailureAt },
    })],
    ['recovery verification from before the last failure', (incident: TriageIncidentCard) => ({
      ...incident, recoveryVerification: { ...incident.recoveryVerification!, at: incident.latestFailureAt - 1 },
    })],
  ] as const)('leaves an incident unclosed with %s', (_, changeIncident) => {
    const initial = createIncidentTriageState();
    const incident = changeIncident(initial.incidents[0]!);
    const state = { ...initial, incidents: [incident, initial.incidents[1]!] };
    const rejected = reduceIncidentTriage(state, close);

    expect(rejected.incidents).toBe(state.incidents);
    expect(rejected.feedback?.tone).toBe('warn');
    expect(rejected.incidents[0]?.closure).toBeNull();
    expect(reduceIncidentTriage(rejected, recur)).toBe(rejected);
  });

  it('records acknowledgement and assignment only on the suggestion row', () => {
    const initial = createIncidentTriageState();
    const read = reduceIncidentTriage(initial, { type: 'acknowledge', incidentCycleId: sseId });
    const assigned = reduceIncidentTriage(read, {
      type: 'assign', incidentCycleId: sseId, operatorLabel: '合成值守员',
    });
    const rejected = reduceIncidentTriage(assigned, { ...close, incidentCycleId: sseId });

    expect(assigned.incidents[0]).toBe(initial.incidents[0]);
    expect(assigned.incidents[1]).toMatchObject({
      acknowledgedAt: read.clock,
      assignment: { at: assigned.clock, operatorLabel: '合成值守员' },
      executionReceipt: null,
      recoveryVerification: null,
      closure: null,
    });
    expect(assigned.feedback?.message).toContain('复查时间未设置');
    expect(rejected.incidents).toBe(assigned.incidents);
  });

  it('preserves the closed snapshot and opens exactly one clean linked cycle', () => {
    const initial = createIncidentTriageState();
    expect(reduceIncidentTriage(initial, recur)).toBe(initial);
    const read = reduceIncidentTriage(initial, { type: 'acknowledge', incidentCycleId: pgId });
    const assigned = reduceIncidentTriage(read, { ...close, type: 'assign' });
    const closed = reduceIncidentTriage(assigned, close);
    const prior = closed.incidents[0]!;
    expect(prior.status).toBe('closed_verified');
    expect(prior.closure).toEqual({ at: closed.clock, operatorLabel: '合成值守员' });
    expect(prior.closure!.at).toBeGreaterThan(prior.recoveryVerification!.at);
    expect(canSimulateIncidentRecurrence(prior, closed.incidents)).toBe(true);
    expect(reduceIncidentTriage(closed, fail)).toBe(closed);

    const recurred = reduceIncidentTriage(closed, recur);
    const child = recurred.incidents[2]!;
    expect(recurred.incidents).toHaveLength(3);
    expect(recurred.incidents[0]).toBe(prior);
    expect(recurred.incidents[1]).toBe(initial.incidents[1]);
    expect(child).toMatchObject({
      incidentCycleId: `${pgId}_c2`,
      linkedPriorCycleId: pgId,
      cycleNumber: 2,
      status: 'open',
      mergedAlertCount: 1,
      foldedDuplicateCount: 0,
      firstObservedAt: recurred.clock,
      latestFailureAt: recurred.clock,
      executionReceipt: null,
      recoveryVerification: null,
      acknowledgedAt: null,
      assignment: null,
      closure: null,
    });
    expect(child.firstObservedAt).toBeGreaterThan(prior.closure!.at);
    expect(canSimulateIncidentRecurrence(prior, recurred.incidents)).toBe(false);
    expect(reduceIncidentTriage(recurred, recur)).toBe(recurred);
    expect(reduceIncidentTriage(recurred, close)).toBe(recurred);
    expect(reduceIncidentTriage(recurred, { ...close, type: 'assign', operatorLabel: '另一位值守员' })).toBe(recurred);
    expect(reduceIncidentTriage(recurred, { type: 'acknowledge', incidentCycleId: pgId })).toBe(recurred);

    const childRead = reduceIncidentTriage(recurred, {
      type: 'acknowledge', incidentCycleId: child.incidentCycleId,
    });
    expect(childRead.incidents[0]).toBe(prior);
    expect(childRead.incidents[1]).toBe(initial.incidents[1]);
    expect(childRead.incidents[2]?.acknowledgedAt).toBe(childRead.clock);
  });
});
