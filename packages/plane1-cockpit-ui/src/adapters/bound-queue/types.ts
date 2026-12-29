import type { ComposerSubmitPayload, EngineSelection } from '../../types';

/** Stable IDs from the projection that owns the composer at submit time. */
export interface BoundQueueTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly sessionId: string;
  readonly botId: string;
  readonly engine: Readonly<EngineSelection>;
}

export interface BoundCommandRef {
  readonly target: BoundQueueTarget;
  /** Allocate once per user submission and reuse for any retry of that submission. */
  readonly commandId: string;
}

export interface BoundCommand extends BoundCommandRef {
  readonly payload: {
    readonly text: ComposerSubmitPayload['text'];
    readonly mentions: readonly string[];
    readonly attachments: readonly Readonly<ComposerSubmitPayload['attachments'][number]>[];
  };
}

export interface BoundRun extends BoundCommandRef {
  readonly runId: string;
}

export type TargetAvailability = 'ready' | 'busy' | 'unavailable';

/** Authoritative transport result. A lost or timed-out response is unknown. */
export type DispatchResolution =
  | { readonly status: 'running' | 'finished'; readonly run: BoundRun }
  | { readonly status: 'not-accepted'; readonly command: BoundCommandRef };

export type DispatchReceipt = DispatchResolution | { readonly status: 'unknown' };

/** Acknowledging an abort request is distinct from confirming the run stopped. */
export type CancelReceipt =
  | { readonly status: 'cancelled'; readonly run: BoundRun }
  | { readonly status: 'unconfirmed' };

export interface BoundQueueTransport {
  /** Evaluate the full bound target against the host's latest state. */
  getAvailability(target: BoundQueueTarget): TargetAvailability;
  /** Validate the binding at the transport boundary and forward commandId as the idempotency key. */
  dispatch(command: BoundCommand): Promise<DispatchReceipt>;
  /** Target the explicit run. Report cancellation only on authoritative terminal confirmation. */
  cancel(run: BoundRun): Promise<CancelReceipt>;
}

export type QueueEntryState =
  | { readonly kind: 'queued' | 'dispatching' | 'not-accepted' | 'dispatch-unknown' }
  | { readonly kind: 'running' | 'cancelling' | 'cancellation-unknown'; readonly run: BoundRun };

export interface QueueSnapshotItem {
  readonly command: BoundCommand;
  readonly state: QueueEntryState;
}

export type EnqueueResult =
  | { readonly status: 'queued'; readonly command: BoundCommand }
  | { readonly status: 'duplicate' };

/** 'finished' also covers a terminal event matched by the dispatch receipt. */
export type DispatchNextResult =
  | 'empty'
  | 'busy'
  | 'unavailable'
  | 'in-flight'
  | 'not-accepted'
  | 'dispatch-unknown'
  | 'running'
  | 'finished';
