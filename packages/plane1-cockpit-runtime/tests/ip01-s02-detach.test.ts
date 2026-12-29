import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as session from '../src/ip01-detach-session';
import { executeAtomicCommand } from '../../../src/commands/executor';

let detachSession: typeof session;

const binding = {
  tenantId: 'tnt_fixture',
  actorId: 'actor_fixture',
  idempotencyKey: 'idem_fixture',
  operationId: 'op_fixture',
  sourceId: 'source_fixture',
  sourceRevision: 'rev_fixture',
  authorizationId: 'auth_fixture',
  controlEpoch: 4,
};
const assignment = { nodeId: 'fixture-runner', endpointUrl: 'https://runner.invalid', leaseExpiresAt: 10_000 };
const receipt = {
  ok: true, dispatchId: binding.operationId, nodeId: assignment.nodeId, pgid: 77,
  status: 'aborted', stopOperationId: 'stop_fixture', controlEpoch: 4, abortedAt: new Date(9).toISOString(),
  survivingOrphanCount: 0, survivingPids: [], verifiedZeroOrphans: true,
  sentinelPipeClosed: true, containmentLevel: 'posix_pgid_fd_fence',
  signalsSent: [], killDurationMs: 0,
} as const;

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function harness(options: { launch?: () => Promise<void>; stop?: () => Promise<unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ip01-s02-cockpit-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'detach.sqlite');
  let now = 1;
  const events: session.DetachEvent[] = [];
  let state: 'live' | 'terminal' = 'live';
  const launch = vi.fn(options.launch ?? (async () => {}));
  const stop = vi.fn(options.stop ?? (async () => receipt));
  const read = vi.fn(async (_assignment: typeof assignment, _operationId: string, afterSeq: number) => ({
    state,
    events: events.filter((event) => event.seq > afterSeq),
  }));
  function open() {
    const store = new detachSession.SqliteIp01DetachStore(filename);
    const manager = new detachSession.Ip01DetachSessionManager(
      { store, launch, read, stopThroughControl: stop, now: () => now, pollIntervalMs: 10_000 },
    );
    cleanup.push(() => { manager.dispose(); store.close(); });
    return manager;
  }
  function append(event: session.DetachEventInput) {
    events.push({ ...event, seq: events.length + 1, ts: new Date(now).toISOString(), dispatchId: binding.operationId } as session.DetachEvent);
  }
  return { manager: open(), open, read, launch, stop, append, tick: () => ++now,
    terminal: () => { state = 'terminal'; } };
}

function startAndTakeOver(f: ReturnType<typeof harness>) {
  f.append({ type: 'started', pid: 77, pgid: 77, controlEpoch: 4 });
  f.tick();
  f.append({ type: 'taken_over' });
}

describe('IP01 detached formal sessions', () => {
  beforeAll(async () => { detachSession = await import('../src/ip01-detach-session'); });

  it('binds one durable receipt and separates the reservation, start and takeover', async () => {
    const f = harness();
    const original = f.manager.submit(binding);
    expect(f.open().submit({ ...binding, operationId: 'op_unwanted' })).toEqual(original);
    expect(() => f.manager.submit({ ...binding, sourceRevision: 'different' })).toThrow();
    f.manager.reserve(binding.operationId, assignment);
    expect(f.manager.view(binding.operationId)).toMatchObject({ phase: 'reserved', startedAt: null, takenOverAt: null });
    await Promise.all([f.manager.start(binding.operationId), f.open().start(binding.operationId)]);
    expect(f.launch).toHaveBeenCalledTimes(1);
    expect(f.manager.view(binding.operationId).phase).toBe('launch_pending');
    f.append({ type: 'started', pid: 77, pgid: 77, controlEpoch: 4 });
    await f.manager.poll(binding.operationId);
    expect(f.manager.view(binding.operationId)).toMatchObject({ phase: 'started', takenOverAt: null });
    f.tick();
    f.append({ type: 'taken_over' });
    await f.manager.poll(binding.operationId);
    expect(f.open().view(binding.operationId)).toMatchObject({ phase: 'taken_over', lastConfirmedSeq: 2 });
  });

  it('cancels ordinary chat on close and leaves a formal server collector attached', async () => {
    const f = harness();
    const cleanupChat = vi.fn();
    f.manager.closePage({ kind: 'chat', cleanup: cleanupChat });
    expect(cleanupChat).toHaveBeenCalledOnce();
    f.manager.submit(binding);
    f.manager.reserve(binding.operationId, assignment);
    await f.manager.start(binding.operationId);
    const listener = vi.fn();
    const unsubscribe = f.manager.subscribe(binding.operationId, listener);
    startAndTakeOver(f);
    await f.manager.poll(binding.operationId);
    f.manager.closePage({ kind: 'formal', unsubscribe });
    const callsAtClose = listener.mock.calls.length;
    f.tick();
    f.append({ type: 'stdout', chunk: 'synthetic substantive progress' });
    await f.manager.poll(binding.operationId);
    expect(listener).toHaveBeenCalledTimes(callsAtClose);
    expect(f.open().view(binding.operationId)).toMatchObject({
      progress: [{ chunk: 'synthetic substantive progress' }], lastConfirmedSeq: 3,
    });
    expect(f.launch).toHaveBeenCalledOnce();
  });

  it('distinguishes pending stop from verified stop and seals output after the control request', async () => {
    let reply!: (proof: unknown) => void;
    const proof = new Promise<unknown>((resolve) => { reply = resolve; });
    const f = harness({ stop: () => proof });
    f.manager.submit(binding);
    f.manager.reserve(binding.operationId, assignment);
    await f.manager.start(binding.operationId);
    startAndTakeOver(f);
    await f.manager.poll(binding.operationId);
    const stop = f.manager.stop(binding.operationId, 'stop_fixture');
    expect(f.open().view(binding.operationId).phase).toBe('stop_pending_verification');
    f.append({ type: 'stdout', chunk: 'late output' });
    await f.manager.poll(binding.operationId);
    expect(f.manager.view(binding.operationId).progress).toEqual([]);
    expect(f.manager.readLateOutput(binding.operationId)).toMatchObject([{ chunk: 'late output' }]);
    reply(receipt);
    await stop;
    expect(f.open().view(binding.operationId).phase).toBe('stopped');
    await f.open().stop(binding.operationId, 'another_stop');
    await f.open().start(binding.operationId);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.launch).toHaveBeenCalledOnce();
  });

  it.each([
    { ...receipt, sentinelPipeClosed: false },
    { ...receipt, dispatchId: 'changed_operation' },
    { ...receipt, status: 'already_exited' },
    { ...receipt, controlEpoch: 3 },
    { ...receipt, pgid: 78 },
    { ...receipt, stopOperationId: 'unrelated_stop' },
  ])('keeps an unproved stop pending after reset %#', async (unproved) => {
    const f = harness({ stop: async () => unproved });
    f.manager.submit(binding);
    f.manager.reserve(binding.operationId, assignment);
    await f.manager.start(binding.operationId);
    startAndTakeOver(f);
    await f.manager.poll(binding.operationId);
    await f.manager.stop(binding.operationId, 'stop_fixture');
    expect(f.open().view(binding.operationId).phase).toBe('stop_pending_verification');
    expect(f.stop).toHaveBeenCalledOnce();
  });

  it('keeps collecting an uncertain terminal tail and isolates its late output', async () => {
    const f = harness();
    f.manager.submit(binding);
    f.manager.reserve(binding.operationId, assignment);
    await f.manager.start(binding.operationId);
    startAndTakeOver(f);
    f.append({ type: 'abort_requested', reason: 'manual stop', controlEpoch: 4 });
    f.append({ type: 'exited', status: 'aborted', exitCode: null, signal: 'SIGTERM', durationMs: 1 });
    f.terminal();
    await f.manager.poll(binding.operationId);
    expect(f.manager.view(binding.operationId).phase).toBe('stop_pending_verification');
    f.append({ type: 'stderr', chunk: 'arrived after unverified terminal' });
    const restored = f.open();
    await restored.poll(binding.operationId);
    expect(restored.view(binding.operationId)).toMatchObject({ lastConfirmedSeq: 5, progress: [] });
    expect(restored.readLateOutput(binding.operationId)).toMatchObject([
      { seq: 5, chunk: 'arrived after unverified terminal' },
    ]);
  });

  it('keeps the last confirmed progress when the original read fails or has a gap', async () => {
    const f = harness();
    f.manager.submit(binding);
    f.manager.reserve(binding.operationId, assignment);
    await f.manager.start(binding.operationId);
    startAndTakeOver(f);
    f.append({ type: 'stdout', chunk: 'verified' });
    await f.manager.poll(binding.operationId);
    f.read.mockRejectedValueOnce(new Error('lost node'));
    await f.manager.poll(binding.operationId);
    expect(f.manager.view(binding.operationId)).toMatchObject({
      phase: 'unverifiable', lastConfirmedSeq: 3, progress: [{ chunk: 'verified' }],
    });
    f.read.mockResolvedValueOnce({ state: 'live', events: [
      { type: 'stdout', chunk: 'unproven', dispatchId: binding.operationId, seq: 5, ts: new Date(4).toISOString() },
    ] });
    const restored = f.open();
    await restored.poll(binding.operationId);
    await restored.start(binding.operationId);
    expect(restored.view(binding.operationId)).toMatchObject({
      phase: 'unverifiable', verificationIssue: 'journal_sequence_gap', lastConfirmedSeq: 3,
      progress: [{ chunk: 'verified' }],
    });
    expect(f.launch).toHaveBeenCalledOnce();
  });

  it.each(['T4', 'T5'] as const)('freezes a %s recorded decision on a cross-store interruption after reset', async (stage) => {
    const f = harness();
    const decision = { stage, decisionId: 'decision_fixture' };
    const apply = vi.fn(async () => { throw new Error('synthetic torn side effect'); });
    f.manager.submit(binding);
    f.manager.reserve(binding.operationId, assignment);
    await f.manager.applyRecordedDecision(binding.operationId, decision, apply);
    const restored = f.open();
    expect(restored.view(binding.operationId)).toMatchObject({ phase: 'decision_execution_unverified' });
    await restored.applyRecordedDecision(binding.operationId, decision, apply);
    await restored.start(binding.operationId);
    expect(apply).toHaveBeenCalledOnce();
    expect(f.launch).not.toHaveBeenCalled();
  });

  it('reconciles an authoritative decision missing its execution-side record without sending it', async () => {
    const f = harness();
    f.manager.submit(binding);
    f.manager.reserve(binding.operationId, assignment);
    f.open().reconcileRecordedDecision(binding.operationId, { stage: 'T5', decisionId: 'decision_fixture' });
    await f.manager.start(binding.operationId);
    expect(f.manager.view(binding.operationId).phase).toBe('decision_execution_unverified');
    expect(f.launch).not.toHaveBeenCalled();
  });
});

describe('IP01 B1 required pending dispatch', () => {
  function transaction(replay?: 'missing_pending' | 'committed_pending', raceConstraint?: string) {
    const statements: string[] = [];
    const storedOperation = 'stored_fixture';
    const storedReceipt = { operationId: storedOperation };
    const pending = { dispatchId: binding.operationId, kind: 'formal_assignment', targetResourceId: binding.sourceId, payload: {} };
    const run = (includeIntent: boolean, loseWrite = false) => executeAtomicCommand({
      pool: {
        connect: async () => ({
          release() {},
          query: async (query: string | { text: string }, args?: unknown[]) => {
            const sql = typeof query === 'string' ? query : query.text;
            statements.push(sql);
            if (raceConstraint && sql.startsWith('insert into "command_idempotency"')) {
              throw Object.assign(new Error('synthetic PostgreSQL unique violation'), {
                code: '23505', constraint: raceConstraint,
              });
            }
            if (replay && sql.startsWith('select') && (!raceConstraint || statements.includes('ROLLBACK'))) {
              if (sql.includes('from "audit_events"')) {
                return { rows: replay === 'committed_pending' ? [['pending_fixture']] : [] };
              }
              return { rows: [[
                'command_fixture', binding.tenantId, binding.actorId, binding.idempotencyKey,
                storedOperation, 'formal:fixture', 'formal.submit', 'a'.repeat(64), 1, 200,
                storedReceipt, new Date(0).toISOString(),
              ]] };
            }
            if (sql.includes('returning') && args?.includes('dispatch.pending')) {
              return { rows: loseWrite ? [] : [[args[0]]] };
            }
            return { rows: [] };
          },
        }),
      } as unknown as Pool,
      envelope: {
        ...binding, projectId: 'proj_fixture', intent: 'formal.submit', scope: 'formal:fixture',
        paramsHash: 'a'.repeat(64), submittedAt: new Date(0).toISOString(), ifMatchVersion: 1,
      },
      resourceType: 'formal_assignment', resourceId: binding.sourceId,
      executionMode: 'byos_internal_self_use', policyEpoch: 1, controlEpoch: 4,
      requirePendingDispatch: true,
      loadCurrentVersion: async () => 1,
      mutate: async (_tx, client) => {
        await client.query('SYNTHETIC MUTATION');
        return { receipt: { operationId: binding.operationId }, pendingDispatch: includeIntent ? pending : null };
      },
    });
    return { run, statements };
  }

  it('rolls back a formal mutation when the intent is missing', async () => {
    const { run, statements } = transaction();
    await expect(run(false)).rejects.toThrow(/pending dispatch/i);
    expect(statements).toContain('SYNTHETIC MUTATION');
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(statements).not.toContain('COMMIT');
  });

  it('rolls back when the durable pending insert returns no row', async () => {
    const { run, statements } = transaction();
    await expect(run(true, true)).rejects.toThrow(/pending dispatch/i);
    expect(statements.some((sql) => sql.startsWith('insert into "command_idempotency"'))).toBe(true);
    expect(statements.at(-1)).toBe('ROLLBACK');
  });

  it('rejects a legacy formal replay without a pending record', async () => {
    const { run, statements } = transaction('missing_pending');
    await expect(run(true)).rejects.toThrow(/pending dispatch/i);
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(statements).not.toContain('SYNTHETIC MUTATION');
  });

  it('returns a formal replay only after checking the original pending record', async () => {
    const { run, statements } = transaction('committed_pending');
    await expect(run(true)).resolves.toMatchObject({
      idempotentReplay: true, operationId: 'stored_fixture', pendingDispatch: null,
    });
    expect(statements.at(-2)).toMatch(/select.*"audit_events"/);
    expect(statements.at(-1)).toBe('COMMIT');
    expect(statements).not.toContain('SYNTHETIC MUTATION');
  });

  it.each(['command_idempotency_tenant_key_uidx', 'command_idempotency_operation_uidx'])(
    'reads the winner from a Drizzle-wrapped concurrent replay on %s', async (constraint) => {
      const { run, statements } = transaction('committed_pending', constraint);
      await expect(run(true)).resolves.toMatchObject({
        idempotentReplay: true, operationId: 'stored_fixture', pendingDispatch: null,
      });
      expect(statements).toContain('ROLLBACK');
      expect(statements.at(-1)).toMatch(/select.*"audit_events"/);
      expect(statements).not.toContain('COMMIT');
    },
  );

  it('writes the idempotency row and mandatory pending row before committing', async () => {
    const { run, statements } = transaction();
    await expect(run(true)).resolves.toMatchObject({ operationId: binding.operationId });
    expect(statements.findIndex((sql) => sql.startsWith('insert into "command_idempotency"'))).toBeGreaterThan(0);
    expect(statements.at(-2)).toMatch(/insert into "audit_events".*returning/);
    expect(statements.at(-1)).toBe('COMMIT');
  });
});
