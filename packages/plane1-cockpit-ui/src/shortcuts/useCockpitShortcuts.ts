'use client';

import { useEffect, useRef, useState } from 'react';
import { DOUBLE_ESC_WINDOW_MS } from '../constants';
import type { ShortcutPlatform } from '../types';
import {
  createDoubleEscState,
  detectShortcutPlatform,
  evaluateShortcutEvent,
  type CockpitShortcutAction,
  type DoubleEscState,
} from './shortcutEngine';

export interface UseCockpitShortcutsOptions {
  enabled?: boolean;
  platform?: ShortcutPlatform;
  paletteOpen: boolean;
  modalOpen?: boolean;
  drawerOpen?: boolean;
  isTurnRunning: boolean;
  doubleEscWindowMs?: number;
  now?: () => number;
  onToggleCommandPalette: () => void;
  onCloseCommandPalette: () => void;
  onCloseModal?: () => void;
  onCloseRightDrawer?: () => void;
  onSwitchBotSlot: (slotIndex: 1 | 2 | 3 | 4 | 5) => void;
  onCreateWorktreeSession: () => void;
  onToggleDiffDrawer: () => void;
  onToggleTerminalDrawer: () => void;
  onToggleNeedsYouDrawer: () => void;
  onAbortActiveTurn: () => void;
}

export interface UseCockpitShortcutsResult {
  platform: ShortcutPlatform;
  escAbortArmed: boolean;
}

export function useCockpitShortcuts(
  options: UseCockpitShortcutsOptions,
): UseCockpitShortcutsResult {
  const {
    enabled = true,
    platform: explicitPlatform,
    paletteOpen,
    modalOpen = false,
    drawerOpen = false,
    isTurnRunning,
    doubleEscWindowMs = DOUBLE_ESC_WINDOW_MS,
    now = () => Date.now(),
    onToggleCommandPalette,
    onCloseCommandPalette,
    onCloseModal,
    onCloseRightDrawer,
    onSwitchBotSlot,
    onCreateWorktreeSession,
    onToggleDiffDrawer,
    onToggleTerminalDrawer,
    onToggleNeedsYouDrawer,
    onAbortActiveTurn,
  } = options;

  const platform = explicitPlatform ?? detectShortcutPlatform();
  const escStateRef = useRef<DoubleEscState>(createDoubleEscState());
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [escAbortArmed, setEscAbortArmed] = useState(false);

  const handlersRef = useRef({
    onToggleCommandPalette,
    onCloseCommandPalette,
    onCloseModal,
    onCloseRightDrawer,
    onSwitchBotSlot,
    onCreateWorktreeSession,
    onToggleDiffDrawer,
    onToggleTerminalDrawer,
    onToggleNeedsYouDrawer,
    onAbortActiveTurn,
  });
  handlersRef.current = {
    onToggleCommandPalette,
    onCloseCommandPalette,
    onCloseModal,
    onCloseRightDrawer,
    onSwitchBotSlot,
    onCreateWorktreeSession,
    onToggleDiffDrawer,
    onToggleTerminalDrawer,
    onToggleNeedsYouDrawer,
    onAbortActiveTurn,
  };

  useEffect(() => {
    if (!isTurnRunning) {
      escStateRef.current = createDoubleEscState();
      setEscAbortArmed(false);
      if (armTimerRef.current !== null) {
        clearTimeout(armTimerRef.current);
        armTimerRef.current = null;
      }
    }
  }, [isTurnRunning]);

  useEffect(() => {
    if (!enabled) return;

    const dispatchAction = (action: CockpitShortcutAction) => {
      switch (action.type) {
        case 'toggle_command_palette':
          handlersRef.current.onToggleCommandPalette();
          break;
        case 'close_command_palette':
          handlersRef.current.onCloseCommandPalette();
          break;
        case 'close_modal':
          handlersRef.current.onCloseModal?.();
          break;
        case 'close_right_drawer':
          handlersRef.current.onCloseRightDrawer?.();
          break;
        case 'switch_bot':
          handlersRef.current.onSwitchBotSlot(action.slotIndex);
          break;
        case 'new_worktree':
          handlersRef.current.onCreateWorktreeSession();
          break;
        case 'toggle_diff':
          handlersRef.current.onToggleDiffDrawer();
          break;
        case 'toggle_terminal':
          handlersRef.current.onToggleTerminalDrawer();
          break;
        case 'toggle_needs_you':
          handlersRef.current.onToggleNeedsYouDrawer();
          break;
        case 'abort_turn':
          handlersRef.current.onAbortActiveTurn();
          break;
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const result = evaluateShortcutEvent(
        {
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          repeat: event.repeat,
          isComposing: event.isComposing,
        },
        {
          platform,
          paletteOpen,
          modalOpen,
          drawerOpen,
          isTurnRunning,
          doubleEscWindowMs,
        },
        escStateRef.current,
        now(),
      );

      escStateRef.current = result.nextEscState;
      setEscAbortArmed(result.escArmed);

      if (armTimerRef.current !== null) {
        clearTimeout(armTimerRef.current);
        armTimerRef.current = null;
      }

      if (result.escArmed) {
        armTimerRef.current = setTimeout(() => {
          escStateRef.current = createDoubleEscState();
          setEscAbortArmed(false);
          armTimerRef.current = null;
        }, doubleEscWindowMs + 10);
      }

      if (result.preventDefault) {
        event.preventDefault();
      }
      if (result.action) {
        dispatchAction(result.action);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (armTimerRef.current !== null) {
        clearTimeout(armTimerRef.current);
        armTimerRef.current = null;
      }
    };
  }, [enabled, platform, paletteOpen, modalOpen, drawerOpen, isTurnRunning, doubleEscWindowMs, now]);

  return {
    platform,
    escAbortArmed,
  };
}
