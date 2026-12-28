import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DOUBLE_ESC_WINDOW_MS } from '../constants';
import {
  createDoubleEscState,
  detectShortcutPlatform,
  evaluateShortcutEvent,
  formatBotSlotShortcut,
  formatShortcutLabel,
  useCockpitShortcuts,
} from '../shortcuts';
import type { ShortcutPlatform } from '../types';

function makeKeyEvent(
  key: string,
  overrides: Partial<{
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    repeat: boolean;
    isComposing: boolean;
  }> = {},
) {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    ...overrides,
  };
}

describe('shortcutEngine — platform detection, labels & state machine', () => {
  it('detects mac vs non-mac platforms accurately and formats platform-specific labels', () => {
    expect(detectShortcutPlatform({ platform: 'MacIntel', userAgent: '' })).toBe('mac');
    expect(detectShortcutPlatform({ platform: 'Win32', userAgent: 'Windows NT 10.0' })).toBe('other');
    expect(detectShortcutPlatform({ platform: 'Linux x86_64', userAgent: 'X11; Linux' })).toBe('other');

    expect(formatShortcutLabel('command_palette', 'mac')).toBe('⌘K');
    expect(formatShortcutLabel('command_palette', 'other')).toBe('Ctrl+K');
    expect(formatShortcutLabel('new_worktree', 'mac')).toBe('⌘N');
    expect(formatShortcutLabel('new_worktree', 'other')).toBe('Ctrl+N');
    expect(formatShortcutLabel('toggle_diff', 'mac')).toBe('⌘D');
    expect(formatShortcutLabel('toggle_diff', 'other')).toBe('Ctrl+D');
    expect(formatShortcutLabel('toggle_terminal', 'mac')).toBe('⌘J');
    expect(formatShortcutLabel('toggle_terminal', 'other')).toBe('Ctrl+J');
    expect(formatShortcutLabel('toggle_needs_you', 'mac')).toBe('⌘I');
    expect(formatShortcutLabel('toggle_needs_you', 'other')).toBe('Ctrl+I');
    expect(formatShortcutLabel('abort_turn', 'mac')).toBe('Esc ×2');
    expect(formatShortcutLabel('abort_turn', 'other')).toBe('Esc ×2');

    expect(formatBotSlotShortcut(1, 'mac')).toBe('⌘1');
    expect(formatBotSlotShortcut(5, 'mac')).toBe('⌘5');
    expect(formatBotSlotShortcut(3, 'other')).toBe('Ctrl+3');
  });

  it('dispatches Cmd+K/1-5/N/D/J/I on mac and ignores Ctrl+K to avoid Emacs collisions', () => {
    const ctx = { platform: 'mac' as const, paletteOpen: false, isTurnRunning: false };
    const esc = createDoubleEscState();

    expect(evaluateShortcutEvent(makeKeyEvent('k', { metaKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'toggle_command_palette' });
    expect(evaluateShortcutEvent(makeKeyEvent('k', { ctrlKey: true }), ctx, esc, 1000).action)
      .toBeNull();
    expect(evaluateShortcutEvent(makeKeyEvent('1', { metaKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'switch_bot', slotIndex: 1 });
    expect(evaluateShortcutEvent(makeKeyEvent('5', { metaKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'switch_bot', slotIndex: 5 });
    expect(evaluateShortcutEvent(makeKeyEvent('n', { metaKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'new_worktree' });
    expect(evaluateShortcutEvent(makeKeyEvent('d', { metaKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'toggle_diff' });
    expect(evaluateShortcutEvent(makeKeyEvent('j', { metaKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'toggle_terminal' });
    expect(evaluateShortcutEvent(makeKeyEvent('i', { metaKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'toggle_needs_you' });
  });

  it('dispatches Ctrl+K/1-5/N/D/J/I on Windows/Linux and ignores Meta', () => {
    const ctx = { platform: 'other' as const, paletteOpen: false, isTurnRunning: false };
    const esc = createDoubleEscState();

    expect(evaluateShortcutEvent(makeKeyEvent('k', { ctrlKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'toggle_command_palette' });
    expect(evaluateShortcutEvent(makeKeyEvent('k', { metaKey: true }), ctx, esc, 1000).action)
      .toBeNull();
    expect(evaluateShortcutEvent(makeKeyEvent('4', { ctrlKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'switch_bot', slotIndex: 4 });
    expect(evaluateShortcutEvent(makeKeyEvent('i', { ctrlKey: true }), ctx, esc, 1000).action)
      .toEqual({ type: 'toggle_needs_you' });
  });

  it('enforces double-Esc 600ms window: single Esc never aborts, <=600ms aborts, >600ms re-arms', () => {
    const ctx = {
      platform: 'mac' as const,
      paletteOpen: false,
      isTurnRunning: true,
      doubleEscWindowMs: DOUBLE_ESC_WINDOW_MS,
    };

    // First Esc: arms without aborting
    const first = evaluateShortcutEvent(makeKeyEvent('Escape'), ctx, createDoubleEscState(), 1000);
    expect(first.action).toBeNull();
    expect(first.escArmed).toBe(true);
    expect(first.nextEscState.lastEscAtMs).toBe(1000);

    // Second Esc at +600ms (exact upper boundary): triggers abort
    const secondInWindow = evaluateShortcutEvent(
      makeKeyEvent('Escape'),
      ctx,
      first.nextEscState,
      1600,
    );
    expect(secondInWindow.action).toEqual({ type: 'abort_turn' });
    expect(secondInWindow.preventDefault).toBe(true);
    expect(secondInWindow.escArmed).toBe(false);
    expect(secondInWindow.nextEscState.lastEscAtMs).toBeNull();

    // Negative case: second Esc at +601ms (expired window): does NOT abort, re-arms cleanly
    const secondExpired = evaluateShortcutEvent(
      makeKeyEvent('Escape'),
      ctx,
      first.nextEscState,
      1601,
    );
    expect(secondExpired.action).toBeNull();
    expect(secondExpired.escArmed).toBe(true);
    expect(secondExpired.nextEscState.lastEscAtMs).toBe(1601);
  });

  it('protects against key-repeat, IME composition, idle turns, and open palette on Esc', () => {
    const runningCtx = {
      platform: 'mac' as const,
      paletteOpen: false,
      isTurnRunning: true,
    };

    const armed = evaluateShortcutEvent(
      makeKeyEvent('Escape'),
      runningCtx,
      createDoubleEscState(),
      2000,
    );

    // Holding Escape down (repeat: true) must NOT trigger abort
    const repeated = evaluateShortcutEvent(
      makeKeyEvent('Escape', { repeat: true }),
      runningCtx,
      armed.nextEscState,
      2100,
    );
    expect(repeated.action).toBeNull();

    // IME composing Escape must NOT trigger abort
    const imeEsc = evaluateShortcutEvent(
      makeKeyEvent('Escape', { isComposing: true }),
      runningCtx,
      armed.nextEscState,
      2100,
    );
    expect(imeEsc.action).toBeNull();

    // Idle turn must NOT trigger abort even with rapid double Esc
    const idleCtx = { platform: 'mac' as const, paletteOpen: false, isTurnRunning: false };
    const idle1 = evaluateShortcutEvent(makeKeyEvent('Escape'), idleCtx, createDoubleEscState(), 3000);
    const idle2 = evaluateShortcutEvent(makeKeyEvent('Escape'), idleCtx, idle1.nextEscState, 3100);
    expect(idle1.action).toBeNull();
    expect(idle2.action).toBeNull();

    // When CommandPalette is open, Esc closes palette instead of aborting turn
    const paletteCtx = { platform: 'mac' as const, paletteOpen: true, isTurnRunning: true };
    const paletteEsc = evaluateShortcutEvent(
      makeKeyEvent('Escape'),
      paletteCtx,
      armed.nextEscState,
      2100,
    );
    expect(paletteEsc.action).toEqual({ type: 'close_command_palette' });
    expect(paletteEsc.escArmed).toBe(false);
  });
});

function HookHarness({
  platform,
  isTurnRunning,
  now,
  onToggleCommandPalette,
  onSwitchBotSlot,
  onCreateWorktreeSession,
  onToggleDiffDrawer,
  onToggleTerminalDrawer,
  onToggleNeedsYouDrawer,
  onAbortActiveTurn,
}: {
  platform: ShortcutPlatform;
  isTurnRunning: boolean;
  now: () => number;
  onToggleCommandPalette: () => void;
  onSwitchBotSlot: (slot: 1 | 2 | 3 | 4 | 5) => void;
  onCreateWorktreeSession: () => void;
  onToggleDiffDrawer: () => void;
  onToggleTerminalDrawer: () => void;
  onToggleNeedsYouDrawer: () => void;
  onAbortActiveTurn: () => void;
}) {
  const { escAbortArmed } = useCockpitShortcuts({
    platform,
    paletteOpen: false,
    isTurnRunning,
    now,
    onToggleCommandPalette,
    onCloseCommandPalette: vi.fn(),
    onSwitchBotSlot,
    onCreateWorktreeSession,
    onToggleDiffDrawer,
    onToggleTerminalDrawer,
    onToggleNeedsYouDrawer,
    onAbortActiveTurn,
  });

  return <div data-testid="armed-flag">{escAbortArmed ? 'armed' : 'idle'}</div>;
}

describe('useCockpitShortcuts — live DOM event verification', () => {
  it('fires all callbacks from window keydown and respects deterministic clock for double Esc', () => {
    let fakeClock = 5000;
    const spies = {
      onToggleCommandPalette: vi.fn(),
      onSwitchBotSlot: vi.fn(),
      onCreateWorktreeSession: vi.fn(),
      onToggleDiffDrawer: vi.fn(),
      onToggleTerminalDrawer: vi.fn(),
      onToggleNeedsYouDrawer: vi.fn(),
      onAbortActiveTurn: vi.fn(),
    };

    render(
      <HookHarness
        platform="mac"
        isTurnRunning
        now={() => fakeClock}
        {...spies}
      />,
    );

    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    fireEvent.keyDown(window, { key: '2', metaKey: true });
    fireEvent.keyDown(window, { key: 'n', metaKey: true });
    fireEvent.keyDown(window, { key: 'd', metaKey: true });
    fireEvent.keyDown(window, { key: 'j', metaKey: true });
    fireEvent.keyDown(window, { key: 'i', metaKey: true });

    expect(spies.onToggleCommandPalette).toHaveBeenCalledTimes(1);
    expect(spies.onSwitchBotSlot).toHaveBeenCalledWith(2);
    expect(spies.onCreateWorktreeSession).toHaveBeenCalledTimes(1);
    expect(spies.onToggleDiffDrawer).toHaveBeenCalledTimes(1);
    expect(spies.onToggleTerminalDrawer).toHaveBeenCalledTimes(1);
    expect(spies.onToggleNeedsYouDrawer).toHaveBeenCalledTimes(1);

    // First Esc arms without abort
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('armed-flag')).toHaveTextContent('armed');
    expect(spies.onAbortActiveTurn).not.toHaveBeenCalled();

    // Advance 700ms (expired): still no abort, stays armed for new window
    fakeClock += 700;
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(spies.onAbortActiveTurn).not.toHaveBeenCalled();

    // Advance 350ms (inside 600ms window): triggers abort once!
    fakeClock += 350;
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(spies.onAbortActiveTurn).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('armed-flag')).toHaveTextContent('idle');
  });

  it('P1-5 regression: Esc closes open right drawer / modal first and NEVER triggers accidental double-Esc abort', () => {
    const escState0 = createDoubleEscState();

    // While drawer is open and a turn is running, pressing Esc closes drawer and leaves escArmed=false
    const r1 = evaluateShortcutEvent(
      { key: 'Escape', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
      { platform: 'mac', paletteOpen: false, drawerOpen: true, isTurnRunning: true },
      escState0,
      1_000,
    );
    expect(r1.action).toEqual({ type: 'close_right_drawer' });
    expect(r1.escArmed).toBe(false);
    expect(r1.nextEscState.lastEscAtMs).toBeNull();

    // Immediately pressing Esc again 100ms later (now drawer is closed) only ARMS abort, never aborts on first post-drawer Esc
    const r2 = evaluateShortcutEvent(
      { key: 'Escape', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
      { platform: 'mac', paletteOpen: false, drawerOpen: false, isTurnRunning: true },
      r1.nextEscState,
      1_100,
    );
    expect(r2.action).toBeNull();
    expect(r2.escArmed).toBe(true);

    // While any modal is open, Esc closes modal instead of aborting even if previously armed
    const rModal = evaluateShortcutEvent(
      { key: 'Escape', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
      { platform: 'mac', paletteOpen: false, modalOpen: true, isTurnRunning: true },
      r2.nextEscState,
      1_200,
    );
    expect(rModal.action).toEqual({ type: 'close_modal' });
    expect(rModal.escArmed).toBe(false);
    expect(rModal.nextEscState.lastEscAtMs).toBeNull();
  });
});
