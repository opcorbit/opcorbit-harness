import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  BoundQueue,
  type BoundCommand,
  type BoundCommandRef,
  type BoundQueueTarget,
  type BoundQueueTransport,
  type BoundRun,
  type CancelReceipt,
  type DispatchReceipt,
  type TargetAvailability,
} from '../adapters/bound-queue';

const A: BoundQueueTarget = {
  projectId: 'project-a',
  worktreeId: 'tree-a',
  sessionId: 'session-a',
  botId: 'bot-a',
  engine: { engine: 'codex', model: 'synthetic-a', effort: 'high' },
};
const B: BoundQueueTarget = {
  projectId: 'project-b',
  worktreeId: 'tree-b',
  sessionId: 'session-b',
  botId: 'bot-b',
  engine: { engine: 'grok', model: 'synthetic-b', effort: 'low' },
};

const command = (target: BoundQueueTarget, commandId: string): BoundCommand => ({
  target,
  commandId,
  payload: { text: commandId, mentions: [], attachments: [] },
});

const runFor = ({ target, commandId }: BoundCommandRef, runId = `run-${commandId}`): BoundRun => ({
  target, commandId, runId,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function fixture() {
  const availability = new Map<string, TargetAvailability>();
  const dispatch = vi.fn<BoundQueueTransport['dispatch']>(async (bound) => ({
    status: 'running', run: runFor(bound),
  }));
  const cancel = vi.fn<BoundQueueTransport['cancel']>(async (run) => ({
    status: 'cancelled', run,
  }));
  const getAvailability = vi.fn<BoundQueueTransport['getAvailability']>(
    (target) => availability.get(target.projectId) ?? 'ready',
  );
  const queue = new BoundQueue({ getAvailability, dispatch, cancel });
  return { queue, availability, dispatch, cancel, getAvailability };
}

describe('R3B bound queue', () => {
  it('requires the complete binding and command/run correlations in the public types', () => {
    expectTypeOf<Omit<BoundCommand, 'target'>>().not.toExtend<BoundCommand>();
    expectTypeOf<Omit<BoundCommand, 'commandId'>>().not.toExtend<BoundCommand>();
    expectTypeOf<Omit<BoundRun, 'runId'>>().not.toExtend<BoundRun>();
    expectTypeOf<Omit<BoundQueueTarget, 'projectId'>>().not.toExtend<BoundQueueTarget>();
    expectTypeOf<Omit<BoundQueueTarget, 'worktreeId'>>().not.toExtend<BoundQueueTarget>();
    expectTypeOf<Omit<BoundQueueTarget, 'sessionId'>>().not.toExtend<BoundQueueTarget>();
    expectTypeOf<Omit<BoundQueueTarget, 'botId'>>().not.toExtend<BoundQueueTarget>();
    expectTypeOf<Omit<BoundQueueTarget, 'engine'>>().not.toExtend<BoundQueueTarget>();
    expectTypeOf<{ status: 'cancelled' }>().not.toExtend<CancelReceipt>();
    expectTypeOf<{ status: 'running' }>().not.toExtend<DispatchReceipt>();
  });

  it('retains the enqueue-time A2 binding and payload after focus and source mutation', async () => {
    const { queue, availability, dispatch } = fixture();
    const source = { ...A, engine: { ...A.engine } };
    const focus = { target: source };
    availability.set(A.projectId, 'busy');
    const screenshot = new File(['synthetic'], 'fixture.png', { type: 'image/png' });
    const attachment = {
      id: 'image-a', kind: 'image' as const, name: screenshot.name,
      mimeType: screenshot.type, sizeBytes: screenshot.size, previewUrl: '', file: screenshot,
    };
    const payload = { text: 'A2', mentions: ['README.md'], attachments: [attachment] };
    const original = { ...attachment };
    const a2 = queue.enqueue({ target: focus.target, commandId: 'A2', payload });
    expect(a2.status).toBe('queued');
    await expect(queue.dispatchNext(A)).resolves.toBe('busy');

    focus.target = { ...B, engine: { ...B.engine } };
    Object.assign(source, { ...B, engine: source.engine });
    Object.assign(source.engine, B.engine);
    attachment.name = 'changed';
    payload.text = 'changed';
    payload.mentions.push('changed');
    payload.attachments.length = 0;

    await expect(queue.dispatchNext(focus.target)).resolves.toBe('empty');
    availability.set(A.projectId, 'ready');
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      target: A, commandId: 'A2',
      payload: { text: 'A2', mentions: ['README.md'], attachments: [original] },
    });
    const sent = dispatch.mock.calls[0]?.[0];
    expect(sent?.payload.attachments[0]?.file).toBe(screenshot);
    expect(Object.isFrozen(sent?.target)).toBe(true);
    expect(Object.isFrozen(sent?.target.engine)).toBe(true);
    expect(Object.isFrozen(sent?.payload.attachments[0])).toBe(true);
  });

  it('captures engine and attachment fields exposed by typed prototype accessors', async () => {
    class EngineSelectionView {
      get engine() { return A.engine.engine; }
      get model() { return A.engine.model; }
      get effort() { return A.engine.effort; }
    }

    class AttachmentView {
      get id() { return 'attachment-id'; }
      get kind() { return 'image' as const; }
      get name() { return 'synthetic.png'; }
      get mimeType() { return 'image/png'; }
      get sizeBytes() { return 4; }
      get previewUrl() { return ''; }
    }

    const { queue, dispatch } = fixture();
    const input = command({ ...A, engine: new EngineSelectionView() }, 'A1');
    queue.enqueue({ ...input, payload: { ...input.payload, attachments: [new AttachmentView()] } });
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      ...command(A, 'A1'),
      payload: {
        ...input.payload,
        attachments: [{
          id: 'attachment-id', kind: 'image', name: 'synthetic.png',
          mimeType: 'image/png', sizeBytes: 4, previewUrl: '', file: undefined,
        }],
      },
    });
  });

  it('blocks reentrant scheduling during the availability check', async () => {
    const { queue, getAvailability, dispatch } = fixture();
    const nested: Promise<unknown>[] = [];
    queue.enqueue(command(A, 'A1'));
    getAvailability.mockImplementationOnce(() => {
      nested.push(queue.dispatchNext(A));
      return 'ready';
    });

    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    await expect(Promise.all(nested)).resolves.toEqual(['in-flight']);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(command(A, 'A1'));
  });

  it('pauses invalid, unknown or busy targets without losing FIFO, and continues on B', async () => {
    const { queue, availability, dispatch, getAvailability } = fixture();
    const a1 = command(A, 'A1');
    const a2 = command(A, 'A2');
    const b1 = command(B, 'B1');
    for (const item of [a1, b1, a2]) queue.enqueue(item);

    availability.set(A.projectId, 'unavailable');
    await expect(queue.dispatchNext(A)).resolves.toBe('unavailable');
    getAvailability.mockImplementationOnce(() => { throw new Error('unknown target'); });
    await expect(queue.dispatchNext(A)).resolves.toBe('unavailable');
    availability.set(A.projectId, 'busy');
    await expect(queue.dispatchNext(A)).resolves.toBe('busy');
    expect(queue.snapshot(A).map(({ command: item }) => item.commandId)).toEqual(['A1', 'A2']);
    await expect(queue.dispatchNext(B)).resolves.toBe('running');
    expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['B1']);

    availability.set(A.projectId, 'ready');
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    await expect(queue.dispatchNext(A)).resolves.toBe('in-flight');
    expect(queue.finish(runFor(a1))).toBe(true);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['B1', 'A1', 'A2']);
    expect(queue.snapshot(B)[0]?.state).toEqual({ kind: 'running', run: runFor(b1) });
  });

  it.each([
    ['project', { ...A, projectId: 'other' }],
    ['worktree', { ...A, worktreeId: 'other' }],
    ['session', { ...A, sessionId: 'other' }],
    ['Bot', { ...A, botId: 'other' }],
    ['engine', { ...A, engine: { ...A.engine, engine: 'agy' as const } }],
    ['model', { ...A, engine: { ...A.engine, model: 'other' } }],
    ['effort', { ...A, engine: { ...A.engine, effort: 'max' as const } }],
  ] as const)('isolates targets differing only in %s', async (_field, other) => {
    const { queue, dispatch } = fixture();
    queue.enqueue(command(A, 'one'));
    queue.enqueue(command(other, 'two'));
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    await expect(queue.dispatchNext(other)).resolves.toBe('running');
    expect(dispatch.mock.calls.map(([item]) => item.target)).toEqual([A, other]);
  });

  it('distinguishes delimiters in target IDs and rejects blank identifiers', async () => {
    const { queue } = fixture();
    const left = { ...A, projectId: 'a:b', worktreeId: 'c' };
    const right = { ...A, projectId: 'a', worktreeId: 'b:c' };
    expect(() => queue.enqueue(command(A, '   '))).toThrow(TypeError);
    expect(() => queue.enqueue(command({ ...A, sessionId: '' }, 'valid'))).toThrow(TypeError);
    expect(() => queue.enqueue(command({ ...A, engine: { ...A.engine, model: '' } }, 'valid')))
      .toThrow(TypeError);
    expect(queue.enqueue(command(left, 'valid')).status).toBe('queued');
    queue.enqueue(command(right, 'right'));
    await expect(queue.dispatchNext(left)).resolves.toBe('running');
    await expect(queue.dispatchNext(right)).resolves.toBe('running');
  });

  it('cancels only the matching queued command, preserving other commands and its replay tombstone', async () => {
    const { queue, dispatch, cancel } = fixture();
    const a1 = command(A, 'A1');
    const a2 = command(A, 'A2');
    const a3 = command(A, 'A3');
    const b1 = command(B, 'B1');
    for (const item of [a1, a2, b1, a3]) queue.enqueue(item);
    expect(queue.cancelQueued({ target: B, commandId: 'A2' })).toBe(false);
    expect(queue.cancelQueued(a2)).toBe(true);
    expect(queue.cancelQueued(a2)).toBe(false);
    expect(queue.enqueue(a2).status).toBe('duplicate');
    expect(queue.enqueue(command(B, 'A2')).status).toBe('duplicate');

    await queue.dispatchNext(A);
    expect(queue.cancelQueued(a1)).toBe(false);
    expect(queue.finish(runFor(a1))).toBe(true);
    expect(queue.enqueue(a1).status).toBe('duplicate');
    await queue.dispatchNext(A);
    await queue.dispatchNext(B);
    expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['A1', 'A3', 'B1']);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('claims a head before any asynchronous dispatch, with B able to start while A is pending', async () => {
    const { queue, dispatch } = fixture();
    const a1 = command(A, 'A1');
    const pending = deferred<DispatchReceipt>();
    dispatch.mockImplementationOnce(() => pending.promise);
    queue.enqueue(a1);
    queue.enqueue(command(A, 'A2'));
    queue.enqueue(command(B, 'B1'));

    const aDispatch = queue.dispatchNext(A);
    await expect(queue.dispatchNext(A)).resolves.toBe('in-flight');
    expect(queue.enqueue(a1).status).toBe('duplicate');
    expect(queue.cancelQueued(a1)).toBe(false);
    await expect(queue.dispatchNext(B)).resolves.toBe('running');
    pending.resolve({ status: 'running', run: runFor(a1) });
    await expect(aDispatch).resolves.toBe('running');
    expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['A1', 'B1']);
  });

  it('requires explicit retry after confirmed non-acceptance and keeps the command ID and FIFO', async () => {
    const { queue, dispatch } = fixture();
    const a1 = command(A, 'A1');
    const a2 = command(A, 'A2');
    queue.enqueue(a1);
    queue.enqueue(a2);
    dispatch.mockResolvedValueOnce({ status: 'not-accepted', command: a1 });
    await expect(queue.dispatchNext(A)).resolves.toBe('not-accepted');
    await expect(queue.dispatchNext(A)).resolves.toBe('not-accepted');
    expect(queue.retry({ target: B, commandId: a1.commandId })).toBe(false);
    expect(queue.retry(a2)).toBe(false);
    expect(queue.retry(a1)).toBe(true);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(queue.finish(runFor(a1))).toBe(true);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['A1', 'A1', 'A2']);
    expect(dispatch.mock.calls[0]?.[0]).toBe(dispatch.mock.calls[1]?.[0]);
  });

  it('holds ambiguous dispatch until matching reconciliation and never blindly retries', async () => {
    const { queue, dispatch, cancel } = fixture();
    const a1 = command(A, 'A1');
    queue.enqueue(a1);
    queue.enqueue(command(A, 'A2'));
    queue.enqueue(command(B, 'B1'));
    dispatch.mockRejectedValueOnce(new Error('response lost'));

    await expect(queue.dispatchNext(A)).resolves.toBe('dispatch-unknown');
    await expect(queue.dispatchNext(A)).resolves.toBe('dispatch-unknown');
    expect(queue.retry(a1)).toBe(false);
    expect(queue.cancelQueued(a1)).toBe(false);
    expect(queue.finish(runFor(a1))).toBe(false);
    expect(queue.reconcile(a1, { status: 'not-accepted', command: command(B, 'A1') })).toBe(false);
    await expect(queue.dispatchNext(B)).resolves.toBe('running');
    expect(queue.reconcile(a1, { status: 'running', run: runFor(a1) })).toBe(true);
    expect(queue.reconcile(a1, { status: 'not-accepted', command: a1 })).toBe(false);
    expect(queue.finish(runFor(a1, 'wrong-run'))).toBe(false);
    expect(queue.finish(runFor(command(B, 'A1')))).toBe(false);
    expect(queue.finish(runFor(a1))).toBe(true);
    expect(queue.finish(runFor(a1))).toBe(false);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['A1', 'B1', 'A2']);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('treats a receipt for another target or an empty run ID as ambiguous', async () => {
    const { queue, dispatch } = fixture();
    const a1 = command(A, 'A1');
    queue.enqueue(a1);
    dispatch.mockResolvedValueOnce({ status: 'running', run: runFor(command(B, 'A1')) });
    await expect(queue.dispatchNext(A)).resolves.toBe('dispatch-unknown');
    expect(queue.reconcile(a1, { status: 'finished', run: runFor(a1, ' ') })).toBe(false);
    expect(queue.reconcile(a1, { status: 'not-accepted', command: a1 })).toBe(true);
    expect(queue.retry(a1)).toBe(true);
    dispatch.mockResolvedValueOnce({ status: 'finished', run: runFor(a1) });
    await expect(queue.dispatchNext(A)).resolves.toBe('finished');
    expect(queue.snapshot(A)).toEqual([]);
    expect(queue.enqueue(a1).status).toBe('duplicate');
  });

  it('ignores a delayed A abort reply after B and A’s successor start', async () => {
    const { queue, cancel, dispatch } = fixture();
    const a1 = command(A, 'A1');
    const a2 = command(A, 'A2');
    const b1 = command(B, 'B1');
    const b2 = command(B, 'B2');
    for (const item of [a1, a2, b1, b2]) queue.enqueue(item);
    const a1Run = runFor(a1);
    const reply = deferred<CancelReceipt>();
    const controllers = new Map([
      [a1.commandId, new AbortController()],
      [b1.commandId, new AbortController()],
    ]);
    cancel.mockImplementationOnce(async ({ commandId }) => {
      const controller = controllers.get(commandId);
      const receipt = await reply.promise;
      controller?.abort();
      return receipt;
    });
    await queue.dispatchNext(A);
    await expect(queue.cancelRunning(runFor(a1, 'wrong-run'))).resolves.toBe('ignored');
    const cancelling = queue.cancelRunning(a1Run);
    await expect(queue.cancelRunning(a1Run)).resolves.toBe('ignored');
    expect(cancel).toHaveBeenCalledExactlyOnceWith(a1Run);

    expect(queue.finish(a1Run)).toBe(true);
    await queue.dispatchNext(B);
    await queue.dispatchNext(A);
    const bBefore = queue.snapshot(B);
    const aBefore = queue.snapshot(A);
    reply.resolve({ status: 'cancelled', run: a1Run });
    await expect(cancelling).resolves.toBe('ignored');
    expect(controllers.get(a1.commandId)?.signal.aborted).toBe(true);
    expect(controllers.get(b1.commandId)?.signal.aborted).toBe(false);
    expect(queue.snapshot(B)).toEqual(bBefore);
    expect(queue.snapshot(A)).toEqual(aBefore);
    expect(queue.snapshot(B)[0]?.state).toEqual({ kind: 'running', run: runFor(b1) });
    expect(queue.snapshot(A)[0]?.state).toEqual({ kind: 'running', run: runFor(a2) });
    expect(queue.finish(a1Run)).toBe(false);
    await expect(queue.dispatchNext(B)).resolves.toBe('in-flight');
    expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['A1', 'B1', 'A2']);
  });

  it.each(['rejected', 'mismatched', 'unconfirmed'] as const)(
    'holds the run on a %s cancellation until a trusted terminal event',
    async (reason) => {
      const { queue, cancel } = fixture();
      const a1 = command(A, 'A1');
      const a2 = command(A, 'A2');
      queue.enqueue(a1);
      queue.enqueue(a2);
      await queue.dispatchNext(A);
      const a1Run = runFor(a1);
      if (reason === 'rejected') cancel.mockRejectedValueOnce(new Error('abort timeout'));
      if (reason === 'mismatched') {
        cancel.mockResolvedValueOnce({ status: 'cancelled', run: runFor(command(B, 'A1')) });
      }
      if (reason === 'unconfirmed') cancel.mockResolvedValueOnce({ status: 'unconfirmed' });

      await expect(queue.cancelRunning(a1Run)).resolves.toBe('unconfirmed');
      expect(queue.snapshot(A)[0]?.state.kind).toBe('cancellation-unknown');
      await expect(queue.dispatchNext(A)).resolves.toBe('in-flight');
      await expect(queue.cancelRunning(a1Run)).resolves.toBe('ignored');
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(queue.finish(a1Run)).toBe(true);
      await expect(queue.dispatchNext(A)).resolves.toBe('running');
    },
  );

  it('releases only A on a confirmed matching cancellation while B remains running', async () => {
    const { queue, cancel } = fixture();
    const a1 = command(A, 'A1');
    const a2 = command(A, 'A2');
    const b1 = command(B, 'B1');
    for (const item of [a1, a2, b1]) queue.enqueue(item);
    await queue.dispatchNext(A);
    await queue.dispatchNext(B);
    // A's request contains its immutable target even when B has since started.
    await expect(queue.cancelRunning(runFor(a1))).resolves.toBe('cancelled');
    expect(cancel).toHaveBeenCalledExactlyOnceWith(runFor(a1));
    expect(queue.enqueue(a1).status).toBe('duplicate');
    expect(queue.snapshot(A).map(({ command: item }) => item.commandId)).toEqual(['A2']);
    expect(queue.snapshot(B)[0]?.state).toEqual({ kind: 'running', run: runFor(b1) });
    expect(queue.finish(runFor(a1))).toBe(false);
  });
});

describe('R3B v2 terminal events around the dispatch receipt', () => {
  function pendingPair() {
    const base = fixture();
    const a = command(A, 'a');
    const b = command(A, 'b');
    const aRun = runFor(a);
    const reply = deferred<DispatchReceipt>();
    base.queue.enqueue(a);
    base.queue.enqueue(b);
    base.dispatch.mockImplementationOnce(() => reply.promise);
    const aDispatch = base.queue.dispatchNext(A);
    expect(base.dispatch.mock.calls.map(([sent]) => sent.commandId)).toEqual(['a']);
    return { ...base, a, b, aRun, reply, aDispatch };
  }

  it.each(['ACK first', 'finish first'] as const)(
    'releases the head exactly once with %s',
    async (order) => {
      const { queue, dispatch, aRun, b, aDispatch, reply } = pendingPair();
      if (order === 'finish first') {
        expect(queue.finish(runFor(aRun, 'unrelated-before'))).toBe(false);
        expect(queue.finish(aRun)).toBe(false);
        expect(queue.finish(aRun)).toBe(false);
        expect(queue.finish(runFor(aRun, 'unrelated-after'))).toBe(false);
      }
      await expect(queue.dispatchNext(A)).resolves.toBe('in-flight');
      expect(queue.snapshot(A).map(({ state }) => state.kind)).toEqual(['dispatching', 'queued']);
      reply.resolve({ status: 'running', run: aRun });
      if (order === 'ACK first') {
        await expect(aDispatch).resolves.toBe('running');
        expect(queue.finish(aRun)).toBe(true);
      } else {
        await expect(aDispatch).resolves.toBe('finished');
      }

      expect(queue.finish(aRun)).toBe(false);
      expect(queue.snapshot(A).map(({ command: item }) => item.commandId)).toEqual(['b']);
      // The old terminal tuple cannot finish b even if the transport reuses the run ID.
      const bRun = runFor(b, aRun.runId);
      dispatch.mockResolvedValueOnce({ status: 'running', run: bRun });
      await expect(queue.dispatchNext(A)).resolves.toBe('running');
      expect(queue.finish(aRun)).toBe(false);
      await expect(queue.dispatchNext(A)).resolves.toBe('in-flight');
      expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['a', 'b']);
      expect(queue.finish(bRun)).toBe(true);
      await expect(queue.dispatchNext(A)).resolves.toBe('empty');
    },
  );

  it.each([
    ['wrong run', (run: BoundRun) => ({ ...run, runId: 'run-other' })],
    ['wrong command', (run: BoundRun) => ({ ...run, commandId: 'b' })],
    ['wrong target', (run: BoundRun) => ({
      ...run, target: { ...run.target, sessionId: 'other-session' },
    })],
    ['empty run', (run: BoundRun) => ({ ...run, runId: ' ' })],
  ] as const)('holds a for a %s terminal event before the ACK', async (_label, event) => {
    const { queue, dispatch, aRun, aDispatch, reply } = pendingPair();
    expect(queue.finish(event(aRun))).toBe(false);
    reply.resolve({ status: 'running', run: aRun });
    await expect(aDispatch).resolves.toBe('running');
    await expect(queue.dispatchNext(A)).resolves.toBe('in-flight');
    expect(queue.finish(event(aRun))).toBe(false);
    expect(dispatch.mock.calls.map(([item]) => item.commandId)).toEqual(['a']);
    expect(queue.finish(aRun)).toBe(true);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
  });

  it('does not retain terminal events raised during availability lookup', async () => {
    const { queue, dispatch, getAvailability } = fixture();
    const a = command(A, 'a');
    const aRun = runFor(a);
    queue.enqueue(a);
    queue.enqueue(command(A, 'b'));
    getAvailability.mockImplementationOnce(() => {
      expect(dispatch).not.toHaveBeenCalled();
      expect(queue.finish(aRun)).toBe(false);
      return 'ready';
    });

    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    await expect(queue.dispatchNext(A)).resolves.toBe('in-flight');
    expect(queue.finish(aRun)).toBe(true);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
  });

  it('captures a matching terminal event delivered synchronously by dispatch', async () => {
    const { queue, dispatch } = fixture();
    const a = command(A, 'a');
    queue.enqueue(a);
    queue.enqueue(command(A, 'b'));
    dispatch.mockImplementationOnce(async (sent) => {
      const run = runFor(sent);
      expect(queue.finish(run)).toBe(false);
      return { status: 'running', run };
    });

    await expect(queue.dispatchNext(A)).resolves.toBe('finished');
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(dispatch.mock.calls.map(([sent]) => sent.commandId)).toEqual(['a', 'b']);
  });

  it('preserves an early terminal event through an ambiguous ACK until matching reconciliation', async () => {
    const { queue, a, aRun, aDispatch, reply } = pendingPair();
    expect(queue.finish(aRun)).toBe(false);
    const wrongRun = { ...aRun, target: { ...A, sessionId: 'other-session' } };
    reply.resolve({ status: 'running', run: wrongRun });
    await expect(aDispatch).resolves.toBe('dispatch-unknown');
    await expect(queue.dispatchNext(A)).resolves.toBe('dispatch-unknown');
    expect(queue.reconcile(a, { status: 'running', run: wrongRun })).toBe(false);
    expect(queue.reconcile(a, { status: 'running', run: aRun })).toBe(true);
    expect(queue.reconcile(a, { status: 'running', run: aRun })).toBe(false);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(queue.snapshot(A)[0]?.command.commandId).toBe('b');
  });

  it('discards attempt-local terminals on confirmed non-acceptance before retrying', async () => {
    const { queue, a, aRun, aDispatch, reply } = pendingPair();
    expect(queue.finish(aRun)).toBe(false);
    reply.resolve({ status: 'not-accepted', command: a });
    await expect(aDispatch).resolves.toBe('not-accepted');
    expect(queue.retry(a)).toBe(true);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    await expect(queue.dispatchNext(A)).resolves.toBe('in-flight');
    expect(queue.finish(aRun)).toBe(true);
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
  });

  it('keeps early terminal candidates separate for simultaneous targets', async () => {
    const { queue, dispatch, aRun, aDispatch, reply } = pendingPair();
    const other = command(B, 'other');
    const otherRun = runFor(other, aRun.runId);
    const otherReply = deferred<DispatchReceipt>();
    queue.enqueue(other);
    dispatch.mockImplementationOnce(() => otherReply.promise);
    const otherDispatch = queue.dispatchNext(B);

    expect(queue.finish(aRun)).toBe(false);
    otherReply.resolve({ status: 'running', run: otherRun });
    await expect(otherDispatch).resolves.toBe('running');
    reply.resolve({ status: 'running', run: aRun });
    await expect(aDispatch).resolves.toBe('finished');
    await expect(queue.dispatchNext(A)).resolves.toBe('running');
    expect(queue.snapshot(B)[0]?.state).toEqual({ kind: 'running', run: otherRun });
    expect(queue.finish(otherRun)).toBe(true);
  });
});
