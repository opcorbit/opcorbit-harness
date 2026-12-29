import { DOUBLE_ESC_WINDOW_MS } from '../constants';
import type { ShortcutPlatform } from '../types';

export type CockpitShortcutKey =
  | 'command_palette'
  | 'switch_bot_1'
  | 'switch_bot_2'
  | 'switch_bot_3'
  | 'switch_bot_4'
  | 'switch_bot_5'
  | 'new_worktree'
  | 'toggle_diff'
  | 'toggle_terminal'
  | 'toggle_needs_you'
  | 'abort_turn';

export type CockpitShortcutAction =
  | { type: 'toggle_command_palette' }
  | { type: 'close_command_palette' }
  | { type: 'close_modal' }
  | { type: 'close_right_drawer' }
  | { type: 'switch_bot'; slotIndex: 1 | 2 | 3 | 4 | 5 }
  | { type: 'new_worktree' }
  | { type: 'toggle_diff' }
  | { type: 'toggle_terminal' }
  | { type: 'toggle_needs_you' }
  | { type: 'abort_turn' };

export interface ShortcutKeyEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

export interface ShortcutEvalContext {
  platform: ShortcutPlatform;
  paletteOpen: boolean;
  modalOpen?: boolean;
  drawerOpen?: boolean;
  isTurnRunning: boolean;
  doubleEscWindowMs?: number;
}

export interface DoubleEscState {
  lastEscAtMs: number | null;
}

export interface ShortcutEvalResult {
  action: CockpitShortcutAction | null;
  preventDefault: boolean;
  nextEscState: DoubleEscState;
  escArmed: boolean;
}

export function createDoubleEscState(): DoubleEscState {
  return { lastEscAtMs: null };
}

export function detectShortcutPlatform(navigatorLike?: {
  platform?: string;
  userAgent?: string;
}): ShortcutPlatform {
  const nav =
    navigatorLike ??
    (typeof navigator !== 'undefined'
      ? { platform: navigator.platform, userAgent: navigator.userAgent }
      : undefined);

  const probe = `${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`.toLowerCase();
  if (/(mac|iphone|ipad|ipod)/.test(probe)) {
    return 'mac';
  }
  return 'other';
}

export function formatShortcutLabel(
  shortcut: CockpitShortcutKey,
  platform: ShortcutPlatform,
): string {
  const mod = platform === 'mac' ? '⌘' : 'Ctrl+';
  switch (shortcut) {
    case 'command_palette':
      return `${mod}K`;
    case 'switch_bot_1':
      return `${mod}1`;
    case 'switch_bot_2':
      return `${mod}2`;
    case 'switch_bot_3':
      return `${mod}3`;
    case 'switch_bot_4':
      return `${mod}4`;
    case 'switch_bot_5':
      return `${mod}5`;
    case 'new_worktree':
      return `${mod}N`;
    case 'toggle_diff':
      return `${mod}D`;
    case 'toggle_terminal':
      return `${mod}J`;
    case 'toggle_needs_you':
      return `${mod}I`;
    case 'abort_turn':
      return 'Esc ×2';
  }
}

export function formatBotSlotShortcut(
  slotIndex: 1 | 2 | 3 | 4 | 5,
  platform: ShortcutPlatform,
): string {
  return platform === 'mac' ? `⌘${slotIndex}` : `Ctrl+${slotIndex}`;
}

export function evaluateShortcutEvent(
  event: ShortcutKeyEventLike,
  context: ShortcutEvalContext,
  escState: DoubleEscState,
  nowMs: number,
): ShortcutEvalResult {
  if (event.isComposing || event.key === 'Process') {
    return {
      action: null,
      preventDefault: false,
      nextEscState: escState,
      escArmed: isEscStillArmed(escState, nowMs, context.doubleEscWindowMs),
    };
  }

  const windowMs = context.doubleEscWindowMs ?? DOUBLE_ESC_WINDOW_MS;

  if (event.key === 'Escape') {
    if (event.repeat) {
      return {
        action: null,
        preventDefault: false,
        nextEscState: escState,
        escArmed: isEscStillArmed(escState, nowMs, windowMs),
      };
    }

    if (context.paletteOpen) {
      return {
        action: { type: 'close_command_palette' },
        preventDefault: true,
        nextEscState: { lastEscAtMs: null },
        escArmed: false,
      };
    }

    if (context.modalOpen) {
      return {
        action: { type: 'close_modal' },
        preventDefault: true,
        nextEscState: { lastEscAtMs: null },
        escArmed: false,
      };
    }

    if (context.drawerOpen) {
      return {
        action: { type: 'close_right_drawer' },
        preventDefault: true,
        nextEscState: { lastEscAtMs: null },
        escArmed: false,
      };
    }

    if (!context.isTurnRunning) {
      return {
        action: null,
        preventDefault: false,
        nextEscState: { lastEscAtMs: null },
        escArmed: false,
      };
    }

    if (
      escState.lastEscAtMs !== null &&
      nowMs - escState.lastEscAtMs >= 0 &&
      nowMs - escState.lastEscAtMs <= windowMs
    ) {
      return {
        action: { type: 'abort_turn' },
        preventDefault: true,
        nextEscState: { lastEscAtMs: null },
        escArmed: false,
      };
    }

    return {
      action: null,
      preventDefault: false,
      nextEscState: { lastEscAtMs: nowMs },
      escArmed: true,
    };
  }

  const primaryMod =
    context.platform === 'mac'
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;

  if (!primaryMod || event.altKey || event.shiftKey) {
    return {
      action: null,
      preventDefault: false,
      nextEscState: { lastEscAtMs: null },
      escArmed: false,
    };
  }

  const lowerKey = event.key.toLowerCase();

  if (lowerKey === 'k') {
    return {
      action: { type: 'toggle_command_palette' },
      preventDefault: true,
      nextEscState: { lastEscAtMs: null },
      escArmed: false,
    };
  }

  if (
    lowerKey === '1' ||
    lowerKey === '2' ||
    lowerKey === '3' ||
    lowerKey === '4' ||
    lowerKey === '5'
  ) {
    return {
      action: {
        type: 'switch_bot',
        slotIndex: Number(lowerKey) as 1 | 2 | 3 | 4 | 5,
      },
      preventDefault: true,
      nextEscState: { lastEscAtMs: null },
      escArmed: false,
    };
  }

  if (lowerKey === 'n') {
    return {
      action: { type: 'new_worktree' },
      preventDefault: true,
      nextEscState: { lastEscAtMs: null },
      escArmed: false,
    };
  }

  if (lowerKey === 'd') {
    return {
      action: { type: 'toggle_diff' },
      preventDefault: true,
      nextEscState: { lastEscAtMs: null },
      escArmed: false,
    };
  }

  if (lowerKey === 'j') {
    return {
      action: { type: 'toggle_terminal' },
      preventDefault: true,
      nextEscState: { lastEscAtMs: null },
      escArmed: false,
    };
  }

  if (lowerKey === 'i') {
    return {
      action: { type: 'toggle_needs_you' },
      preventDefault: true,
      nextEscState: { lastEscAtMs: null },
      escArmed: false,
    };
  }

  return {
    action: null,
    preventDefault: false,
    nextEscState: { lastEscAtMs: null },
    escArmed: false,
  };
}

function isEscStillArmed(
  escState: DoubleEscState,
  nowMs: number,
  windowMs: number = DOUBLE_ESC_WINDOW_MS,
): boolean {
  return (
    escState.lastEscAtMs !== null &&
    nowMs - escState.lastEscAtMs >= 0 &&
    nowMs - escState.lastEscAtMs <= windowMs
  );
}
