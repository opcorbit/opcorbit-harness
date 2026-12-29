/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Plane1DiffResponse,
  Plane1MessagesResponse,
} from '../client-types.ts';

export type SelectionSnapshot<Data> =
  | Readonly<{ status: 'idle' }>
  | Readonly<{ status: 'loading'; targetId: string }>
  | Readonly<{ status: 'ready'; targetId: string; data: Data }>
  | Readonly<{ status: 'error'; targetId: string; error: unknown }>;

export interface SelectionChannel<Data> {
  readonly getSnapshot: () => SelectionSnapshot<Data>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly select: (
    targetId: string,
    load: (targetId: string) => Promise<Data>,
  ) => Promise<void>;
  readonly clear: () => void;
}

function createChannel<Data>(
  responseTargetId: (data: Data) => string | null,
): SelectionChannel<Data> {
  const idle = Object.freeze({ status: 'idle' } as const);
  let snapshot: SelectionSnapshot<Data> = idle;
  const listeners = new Set<() => void>();

  function publish(next: SelectionSnapshot<Data>): void {
    if (snapshot === next) return;
    snapshot = Object.freeze(next);
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async select(targetId, load) {
      if (targetId.trim() === '') {
        publish({
          status: 'error',
          targetId,
          error: new Error('Selection target ID must not be blank'),
        });
        return;
      }

      // Each loading snapshot identifies one request, including a repeated target.
      const pending = { status: 'loading', targetId } as const;
      publish(pending);

      let next: SelectionSnapshot<Data>;
      try {
        const response = await load(targetId);
        if (snapshot !== pending) return;

        // The loader may reuse its response after this selection has published.
        const data = structuredClone(response);
        if (responseTargetId(data) !== targetId) {
          throw new Error('Selection response target does not match the requested target');
        }
        next = { status: 'ready', targetId, data };
      } catch (error) {
        next = { status: 'error', targetId, error };
      }

      if (snapshot === pending) publish(next);
    },
    clear: () => publish(idle),
  };
}

/**
 * Hosts supply loaders that reject failed requests and return structured-cloneable
 * response data. Render from the ready snapshot and treat its data as read-only.
 */
export function createSelectionStateController() {
  return {
    worktree: createChannel<Plane1DiffResponse>(response => response.worktreeId),
    bot: createChannel<Plane1MessagesResponse>(response => response.botId),
  };
}
