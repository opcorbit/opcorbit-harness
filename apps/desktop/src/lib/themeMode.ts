/**
 * Quiet v4 Desktop theme resolution (`prefers-color-scheme`), WCAG contrast
 * verification helper, and narrow-window focus visibility helper.
 */

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export interface ColorSchemeMediaQueryLike {
  matches: boolean;
  addEventListener?: (
    type: 'change',
    listener: (event: { matches: boolean }) => void,
  ) => void;
  removeEventListener?: (
    type: 'change',
    listener: (event: { matches: boolean }) => void,
  ) => void;
  addListener?: (listener: (event: { matches: boolean }) => void) => void;
  removeListener?: (listener: (event: { matches: boolean }) => void) => void;
}

export function detectSystemDarkMode(
  matchMediaFn?: (query: string) => ColorSchemeMediaQueryLike,
): boolean {
  const fn =
    matchMediaFn ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia.bind(window)
      : undefined);
  if (!fn) return false;
  try {
    return Boolean(fn('(prefers-color-scheme: dark)').matches);
  } catch {
    return false;
  }
}

export function resolveEffectiveTheme(
  preference: ThemePreference,
  systemDark: boolean,
): ResolvedTheme {
  if (preference === 'system') {
    return systemDark ? 'dark' : 'light';
  }
  return preference;
}

/**
 * Applies Quiet v4 theme attributes to documentElement:
 * - When following system, removes explicit `data-theme` so CSS
 *   `@media (prefers-color-scheme: dark)` applies natively without override.
 * - When explicitly overridden, sets `data-theme="light" | "dark"`.
 */
export function applyThemePreferenceToDocument(
  root: {
    setAttribute: (name: string, value: string) => void;
    removeAttribute: (name: string) => void;
  },
  preference: ThemePreference,
  resolvedTheme: ResolvedTheme,
): void {
  if (preference === 'system') {
    root.removeAttribute('data-theme');
  } else {
    root.setAttribute('data-theme', preference);
  }
  root.setAttribute('data-theme-mode', preference);
  root.setAttribute('data-resolved-theme', resolvedTheme);
}

export function cycleThemePreference(
  current: ThemePreference,
  resolvedTheme: ResolvedTheme,
): ThemePreference {
  if (current === 'system') {
    return resolvedTheme === 'dark' ? 'light' : 'dark';
  }
  if (current === 'dark') {
    return 'light';
  }
  return 'system';
}

export function subscribeSystemColorScheme(
  onChange: (isDark: boolean) => void,
  matchMediaFn?: (query: string) => ColorSchemeMediaQueryLike,
): () => void {
  const fn =
    matchMediaFn ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia.bind(window)
      : undefined);
  if (!fn) return () => {};
  let mql: ColorSchemeMediaQueryLike;
  try {
    mql = fn('(prefers-color-scheme: dark)');
  } catch {
    return () => {};
  }
  const handler = (event: { matches: boolean }) => {
    onChange(Boolean(event.matches));
  };
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener?.('change', handler);
  }
  if (typeof mql.addListener === 'function') {
    mql.addListener(handler);
    return () => mql.removeListener?.(handler);
  }
  return () => {};
}

export const NARROW_TREE_BREAKPOINT_PX = 1120;

/**
 * Determines whether the left sidebar `.tree` re-login input is actually visible
 * and focusable, or if focus must route to the always-accessible Re-Login Modal.
 */
export function shouldUseReloginModalForFocus(params: {
  viewportWidth: number;
  focusMode: boolean;
  sidebarInputVisible?: boolean;
}): boolean {
  if (params.focusMode) return true;
  if (params.viewportWidth <= NARROW_TREE_BREAKPOINT_PX) return true;
  if (params.sidebarInputVisible === false) return true;
  return false;
}

/**
 * Computes WCAG 2.1 contrast ratio between two hex colors (#rrggbb).
 */
export function computeWcagContrastRatio(hexA: string, hexB: string): number {
  const toLuminance = (hex: string): number => {
    const clean = hex.trim().replace(/^#/, '');
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
      throw new Error(`Invalid 6-digit hex color: ${hex}`);
    }
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const lin = (c: number) =>
      c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const l1 = toLuminance(hexA);
  const l2 = toLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}
