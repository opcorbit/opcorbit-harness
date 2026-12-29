import type { TerminalChunk } from '../../types';

export interface WorktreeTerminalSession {
  readonly worktreeId: string;
  readonly sessionId: string;
  readonly generation: string;
}

export type WorktreeTerminalEvent =
  | { readonly session: WorktreeTerminalSession; readonly kind: 'output'; readonly chunk: TerminalChunk }
  | { readonly session: WorktreeTerminalSession; readonly kind: 'exit'; readonly exitCode: number | null };

export interface WorktreeTerminalPort {
  write(session: WorktreeTerminalSession, data: string): void | Promise<void>;
  /** Request cancellation of this generation only. Resolution acknowledges the request. */
  cancel(session: WorktreeTerminalSession): void | Promise<void>;
}

type WriteResult = 'written' | 'stale-session' | 'write-failed';
type CancelResult = 'cancel-requested' | 'stale-session' | 'cancel-failed';
type ReceiveResult = 'routed' | 'stale-session';

interface Binding {
  readonly session: WorktreeTerminalSession;
  readonly onEvent: (event: WorktreeTerminalEvent) => void;
}

export function createWorktreeTerminalRouter(port: WorktreeTerminalPort) {
  const active = new Map<string, Binding>();

  function find(session: WorktreeTerminalSession): Binding | undefined {
    const binding = active.get(session.worktreeId);
    if (binding?.session.sessionId === session.sessionId
      && binding.session.generation === session.generation) {
      return binding;
    }
  }

  /** Bind an existing host session. Rebinding invalidates the old local route immediately. */
  function bind(
    worktreeId: string,
    sessionId: string,
    onEvent: Binding['onEvent'],
  ): WorktreeTerminalSession {
    if (!worktreeId.trim() || !sessionId.trim()) {
      throw new TypeError('Terminal binding requires a worktree ID and a session ID');
    }
    const generation = Array.from(
      globalThis.crypto.getRandomValues(new Uint32Array(4)),
      (part) => part.toString(16),
    ).join('-');
    const session = Object.freeze({ worktreeId, sessionId, generation });
    active.set(worktreeId, { session, onEvent });
    return session;
  }

  function detach(session: WorktreeTerminalSession): boolean {
    const binding = find(session);
    return binding !== undefined && active.delete(binding.session.worktreeId);
  }

  async function write(session: WorktreeTerminalSession, data: string): Promise<WriteResult> {
    const binding = find(session);
    if (!binding) return 'stale-session';
    try {
      await port.write(binding.session, data);
      return 'written';
    } catch {
      return 'write-failed';
    }
  }

  async function cancel(session: WorktreeTerminalSession): Promise<CancelResult> {
    const binding = find(session);
    if (!binding) return 'stale-session';
    active.delete(binding.session.worktreeId);
    try {
      await port.cancel(binding.session);
      return 'cancel-requested';
    } catch {
      return 'cancel-failed';
    }
  }

  function receive(event: WorktreeTerminalEvent): ReceiveResult {
    const binding = find(event.session);
    if (!binding) return 'stale-session';
    if (event.kind === 'exit') active.delete(binding.session.worktreeId);
    binding.onEvent({ ...event, session: binding.session });
    return 'routed';
  }

  return { bind, detach, write, cancel, receive };
}
