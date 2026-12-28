export {
  createDoubleEscState,
  detectShortcutPlatform,
  evaluateShortcutEvent,
  formatBotSlotShortcut,
  formatShortcutLabel,
  type CockpitShortcutAction,
  type CockpitShortcutKey,
  type DoubleEscState,
  type ShortcutEvalContext,
  type ShortcutEvalResult,
  type ShortcutKeyEventLike,
} from './shortcutEngine';

export {
  useCockpitShortcuts,
  type UseCockpitShortcutsOptions,
  type UseCockpitShortcutsResult,
} from './useCockpitShortcuts';
