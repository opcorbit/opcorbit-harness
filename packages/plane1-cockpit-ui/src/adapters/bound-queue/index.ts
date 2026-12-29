import type {
  BoundCommand,
  BoundCommandRef,
  BoundQueueTarget,
  BoundQueueTransport,
  BoundRun,
  CancelReceipt,
  DispatchNextResult,
  DispatchReceipt,
  DispatchResolution,
  EnqueueResult,
  QueueEntryState,
  QueueSnapshotItem,
} from './types';

export type * from './types';

interface Entry {
  readonly command: BoundCommand;
  state: QueueEntryState;
  earlyTerminalRunIds?: Set<string>;
}

function targetParts(target: BoundQueueTarget): readonly string[] {
  return [
    target.projectId, target.worktreeId, target.sessionId, target.botId,
    target.engine.engine, target.engine.model, target.engine.effort,
  ];
}

function targetKey(target: BoundQueueTarget): string {
  return JSON.stringify(targetParts(target));
}

function hasId(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function matchesCommand(expected: BoundCommandRef, actual: BoundCommandRef): boolean {
  return expected.commandId === actual.commandId
    && targetKey(expected.target) === targetKey(actual.target);
}

function matchesRun(expected: BoundRun, actual: BoundRun): boolean {
  return expected.runId === actual.runId && matchesCommand(expected, actual);
}

function snapshotCommand({ target, commandId, payload }: BoundCommand): BoundCommand {
  return Object.freeze({
    commandId,
    target: Object.freeze({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      sessionId: target.sessionId,
      botId: target.botId,
      engine: Object.freeze({
        engine: target.engine.engine,
        model: target.engine.model,
        effort: target.engine.effort,
      }),
    }),
    payload: Object.freeze({
      text: payload.text,
      mentions: Object.freeze([...payload.mentions]),
      attachments: Object.freeze(payload.attachments.map((item) => Object.freeze({
        id: item.id,
        kind: item.kind,
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        previewUrl: item.previewUrl,
        file: item.file,
      }))),
    }),
  });
}

/**
 * One in-memory queue per host owner. Submit with the current target, then call
 * dispatchNext with the specific target on submission, availability and terminal events.
 */
export class BoundQueue {
  readonly #lanes = new Map<string, Entry[]>();
  readonly #seen = new Set<string>();
  readonly #transport: BoundQueueTransport;

  constructor(transport: BoundQueueTransport) {
    this.#transport = transport;
  }

  enqueue(input: BoundCommand): EnqueueResult {
    const command = snapshotCommand(input);
    if (!hasId(command.commandId) || !targetParts(command.target).every(hasId)) {
      throw new TypeError('A bound command requires a command ID and a complete target');
    }
    if (this.#seen.has(command.commandId)) return { status: 'duplicate' };
    this.#seen.add(command.commandId);
    const key = targetKey(command.target);
    const lane = this.#lanes.get(key) ?? [];
    lane.push({ command, state: { kind: 'queued' } });
    this.#lanes.set(key, lane);
    return { status: 'queued', command };
  }

  snapshot(target: BoundQueueTarget): readonly QueueSnapshotItem[] {
    return this.#lanes.get(targetKey(target))?.map(({ command, state }) => ({
      command,
      state: { ...state },
    })) ?? [];
  }

  async dispatchNext(target: BoundQueueTarget): Promise<DispatchNextResult> {
    const key = targetKey(target);
    const entry = this.#lanes.get(key)?.[0];
    if (!entry) return 'empty';
    const { kind } = entry.state;
    if (kind === 'not-accepted' || kind === 'dispatch-unknown') return kind;
    if (kind !== 'queued') return 'in-flight';

    // Claim before calling the host, including synchronous reentrant notifications.
    entry.state = { kind: 'dispatching' };
    let availability;
    try {
      availability = this.#transport.getAvailability(entry.command.target);
    } catch {
      availability = 'unavailable';
    }
    if (availability !== 'ready') {
      entry.state = { kind: 'queued' };
      return availability === 'busy' ? 'busy' : 'unavailable';
    }

    entry.earlyTerminalRunIds = new Set();
    try {
      const receipt = await this.#transport.dispatch(entry.command);
      const result = this.#applyDispatch(key, entry, receipt);
      if (result) return result;
    } catch {
      // Transport failure cannot establish whether the server accepted the command.
    }
    entry.state = { kind: 'dispatch-unknown' };
    return 'dispatch-unknown';
  }

  /** Allow a new attempt only after authoritative non-acceptance. */
  retry(ref: BoundCommandRef): boolean {
    const entry = this.#matchingHead(ref);
    if (entry?.state.kind !== 'not-accepted') return false;
    entry.state = { kind: 'queued' };
    return true;
  }

  /** Apply current authoritative state for an ambiguous dispatch. */
  reconcile(ref: BoundCommandRef, resolution: DispatchResolution): boolean {
    const entry = this.#matchingHead(ref);
    return entry?.state.kind === 'dispatch-unknown'
      && this.#applyDispatch(targetKey(entry.command.target), entry, resolution) !== undefined;
  }

  cancelQueued(ref: BoundCommandRef): boolean {
    const key = targetKey(ref.target);
    const lane = this.#lanes.get(key);
    if (!lane) return false;
    const index = lane.findIndex(({ command, state }) =>
      command.commandId === ref.commandId && (state.kind === 'queued' || state.kind === 'not-accepted'),
    );
    if (index === -1) return false;
    lane.splice(index, 1);
    if (lane.length === 0) this.#lanes.delete(key);
    return true;
  }

  /**
   * Accept a trusted terminal event. Return true only when this call releases
   * the head. During dispatch the event can be matched later by the receipt.
   */
  finish(run: BoundRun): boolean {
    const entry = this.#matchingHead(run);
    if (!entry) return false;
    if (entry.state.kind === 'dispatching') {
      if (hasId(run.runId)) entry.earlyTerminalRunIds?.add(run.runId);
      return false;
    }
    if (!('run' in entry.state) || !matchesRun(entry.state.run, run)) return false;
    this.#removeHead(targetKey(entry.command.target));
    return true;
  }

  async cancelRunning(run: BoundRun): Promise<'cancelled' | 'unconfirmed' | 'ignored'> {
    const key = targetKey(run.target);
    const entry = this.#matchingHead(run);
    if (entry?.state.kind !== 'running' || !matchesRun(entry.state.run, run)) return 'ignored';
    const attempt = { kind: 'cancelling', run: entry.state.run } as const;
    entry.state = attempt;

    let confirmed = false;
    try {
      const receipt: CancelReceipt = await this.#transport.cancel(attempt.run);
      confirmed = receipt.status === 'cancelled' && matchesRun(attempt.run, receipt.run);
    } catch {
      // A failed cancellation request supplies no evidence that the run stopped.
    }
    if (this.#lanes.get(key)?.[0] !== entry || entry.state !== attempt) return 'ignored';
    if (confirmed) {
      this.#removeHead(key);
      return 'cancelled';
    }
    entry.state = { kind: 'cancellation-unknown', run: attempt.run };
    return 'unconfirmed';
  }

  #matchingHead(ref: BoundCommandRef): Entry | undefined {
    const head = this.#lanes.get(targetKey(ref.target))?.[0];
    return head?.command.commandId === ref.commandId ? head : undefined;
  }

  #removeHead(key: string): void {
    const lane = this.#lanes.get(key);
    lane?.shift();
    if (lane?.length === 0) this.#lanes.delete(key);
  }

  #applyDispatch(
    key: string,
    entry: Entry,
    receipt: DispatchReceipt,
  ): 'running' | 'finished' | 'not-accepted' | undefined {
    if (receipt.status === 'not-accepted') {
      if (!matchesCommand(entry.command, receipt.command)) return undefined;
      delete entry.earlyTerminalRunIds;
      entry.state = { kind: 'not-accepted' };
      return 'not-accepted';
    }
    if (receipt.status === 'running' || receipt.status === 'finished') {
      if (!hasId(receipt.run.runId) || !matchesCommand(entry.command, receipt.run)) return undefined;
      const finishedEarly = entry.earlyTerminalRunIds?.has(receipt.run.runId);
      delete entry.earlyTerminalRunIds;
      if (receipt.status === 'finished' || finishedEarly) {
        this.#removeHead(key);
        return 'finished';
      }
      entry.state = {
        kind: 'running',
        run: Object.freeze({
          target: entry.command.target,
          commandId: entry.command.commandId,
          runId: receipt.run.runId,
        }),
      };
      return 'running';
    }
    return undefined;
  }
}
