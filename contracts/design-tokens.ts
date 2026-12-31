/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Single-Source Design Tokens Contract (Role I Exclusive · Zero DOM / Zero Host Dependencies).
 * Anchored to Six-Platform Design Constitution v0.2 (`052ac958`) and Zane `e3677` approvals.
 * Consumed deterministically by `scripts/generate-design-tokens.mjs` to emit `src/ui/theme/tokens.css`.
 */

export const DESIGN_TOKENS_VERSION = 'quiet-v4-v0.2' as const;

export type ThemeMode = 'light' | 'dark';

export type ChineseRoleKey =
  | 'chief_of_staff'
  | 'researcher'
  | 'requirements_specialist'
  | 'engineer'
  | 'release_specialist';

export interface RoleBadgeToken {
  readonly key: ChineseRoleKey;
  readonly labelZh: string;
  readonly lightInk: string;
  readonly lightBg: string;
  readonly darkInk: string;
  readonly darkBg: string;
}

export interface CorePaletteTokens {
  readonly rail: string;
  readonly panel: string;
  readonly canvas: string;
  readonly surface: string;
  /** Accent/link/focus brand token paired with `inverse` on solid Quiet v4 buttons or with `canvas` for text/icons. */
  readonly primary: string;
  readonly primaryHover: string;
  readonly inverse: string;
  /** Dedicated solid CTA button tokens (normal & hover) guaranteed >= 4.5:1 against `primaryInk` in both themes. */
  readonly solidPrimary: string;
  readonly solidPrimaryHover: string;
  readonly primaryInk: string;
  readonly selectedBg: string;
  readonly selectedInk: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly textPrimary: string;
  readonly textSecondary: string;
  readonly textSubtle: string;
  /** Subtle background surface used by `background: var(--home-subtle)` (distinct from `textSubtle`). */
  readonly subtleBg: string;
  readonly hover: string;
  readonly warn: string;
  readonly warnBg: string;
  readonly warnLine: string;
  readonly good: string;
  readonly goodBg: string;
  readonly goodLine: string;
  readonly bad: string;
  readonly badBg: string;
  readonly badLine: string;
  readonly info: string;
  readonly infoBg: string;
  readonly ai: string;
  readonly aiBg: string;
  readonly chatUserBg: string;
  readonly chatUserText: string;
  readonly cardBg: string;
  readonly highlightBorder: string;
}

export const LIGHT_PALETTE_TOKENS: CorePaletteTokens = {
  rail: '#fcfcfe',
  panel: '#f7f8fa',
  canvas: '#fdfdfe',
  surface: '#ffffff',
  primary: '#455bc4',
  primaryHover: '#4357bf',
  inverse: '#ffffff',
  solidPrimary: '#455bc4',
  solidPrimaryHover: '#4357bf',
  primaryInk: '#ffffff',
  selectedBg: '#e9edff',
  selectedInk: '#344ba9',
  border: '#e9ebf1',
  borderStrong: '#dce1ec',
  textPrimary: '#222632',
  textSecondary: '#565e70',
  textSubtle: '#5c6578',
  subtleBg: '#f5f6fa',
  hover: '#eff0f3',
  warn: '#885118',
  warnBg: '#fcf2df',
  warnLine: '#f5e6cb',
  good: '#216f60',
  goodBg: '#e7f5ee',
  goodLine: '#d2ebdf',
  bad: '#a32f40',
  badBg: '#fcebed',
  badLine: '#f5d8dd',
  info: '#345786',
  infoBg: '#eaf1fb',
  ai: '#635185',
  aiBg: '#f0ecf8',
  chatUserBg: '#eceffd',
  chatUserText: '#273255',
  cardBg: '#f7f8fd',
  highlightBorder: '#c8d1ff',
} as const;

export const DARK_PALETTE_TOKENS: CorePaletteTokens = {
  rail: '#1c1e24',
  panel: '#23262e',
  canvas: '#191b24',
  surface: '#1b202c',
  // Constitution v0.2 dark accent (#97a7fc) paired with deep navy --inverse (#141933 => 7.5:1+)
  primary: '#97a7fc',
  primaryHover: '#b0bdff',
  inverse: '#141933',
  // Constitution v0.2 dark solid CTA (#5267d1 normal => 4.98:1, #455bc4 hover => 6.14:1 with #ffffff)
  solidPrimary: '#5267d1',
  solidPrimaryHover: '#455bc4',
  primaryInk: '#ffffff',
  selectedBg: '#343d63',
  selectedInk: '#d8e0ff',
  border: '#383d49',
  borderStrong: '#464d5f',
  textPrimary: '#ecedf1',
  textSecondary: '#b4bccf',
  textSubtle: '#9ea8be',
  subtleBg: '#222635',
  hover: '#25272e',
  warn: '#f5bc87',
  warnBg: '#372b1e',
  warnLine: '#4f3c25',
  good: '#9ad9c9',
  goodBg: '#17332a',
  goodLine: '#244e3e',
  bad: '#ff9caa',
  badBg: '#3d232a',
  badLine: '#552f39',
  info: '#abc6f8',
  infoBg: '#222f46',
  ai: '#c5b4ed',
  aiBg: '#30293f',
  chatUserBg: '#2a3458',
  chatUserText: '#edf0ff',
  cardBg: '#242a3d',
  highlightBorder: '#687ccc',
} as const;

/**
 * Authoritative 5-role Chinese badge palette (Six-Platform Design Constitution v0.2 §2).
 */
export const ROLE_BADGE_TOKENS: readonly RoleBadgeToken[] = [
  {
    key: 'chief_of_staff',
    labelZh: '幕僚长',
    lightInk: '#6249d1',
    lightBg: '#eee9ff',
    darkInk: '#d8c9ff',
    darkBg: '#3a2d54',
  },
  {
    key: 'researcher',
    labelZh: '研究员',
    lightInk: '#3759bf',
    lightBg: '#e6eeff',
    darkInk: '#bfd0ff',
    darkBg: '#28375e',
  },
  {
    key: 'requirements_specialist',
    labelZh: '需求专员',
    lightInk: '#28796d',
    lightBg: '#e1f4ed',
    darkInk: '#a5e6d3',
    darkBg: '#1d403a',
  },
  {
    key: 'engineer',
    labelZh: '工程师',
    lightInk: '#a3530f',
    lightBg: '#fff0df',
    darkInk: '#ffd3a8',
    darkBg: '#4c3525',
  },
  {
    key: 'release_specialist',
    labelZh: '发布专员',
    lightInk: '#af416b',
    lightBg: '#f9e5ee',
    darkInk: '#f2b8d0',
    darkBg: '#422b38',
  },
] as const;

export const ROLE_BADGE_BY_KEY: Readonly<Record<ChineseRoleKey, RoleBadgeToken>> = {
  chief_of_staff: ROLE_BADGE_TOKENS[0]!,
  researcher: ROLE_BADGE_TOKENS[1]!,
  requirements_specialist: ROLE_BADGE_TOKENS[2]!,
  engineer: ROLE_BADGE_TOKENS[3]!,
  release_specialist: ROLE_BADGE_TOKENS[4]!,
};

/**
 * Unified Six-Platform Layout & Interaction Rulers (Constitution v0.2 §2–§3 & Zane `e3677`).
 */
export const LAYOUT_METRICS = {
  desktopRailWidthPx: 64,
  desktopTreeWidthPx: 224,
  desktopDrawerWidthPx: 348,
  desktopDrawerExpandedWidthPx: 640,
  desktopMinWidthPx: 980,
  desktopMinHeightPx: 640,
  desktopNarrowOverlayBreakpointPx: 1120,
  mobileBreakpointPx: 768,
  mobileBottomNavMaxSlots: 4,
  minTouchTargetPx: 44,
  mobileInputMinFontSizePx: 16,
  fifthNavigationSlotLabel: '功能中心',
  desktopPrimaryNavSlots: ['首页', '对话', '搜索', '项目', '功能中心'],
  mobileBottomNavSlots: ['首页', '对话', '项目', '更多'],
  mobileMoreGridCards: ['功能中心', '日程', '收件箱', '收藏', '最近', '团队'],
} as const;

export type CssVariableMap = Readonly<Record<string, string>>;

function buildSemanticCssVariables(
  palette: CorePaletteTokens,
  mode: ThemeMode,
): CssVariableMap {
  const isLight = mode === 'light';
  const roleInk = (key: ChineseRoleKey): string =>
    isLight ? ROLE_BADGE_BY_KEY[key].lightInk : ROLE_BADGE_BY_KEY[key].darkInk;
  const roleBg = (key: ChineseRoleKey): string =>
    isLight ? ROLE_BADGE_BY_KEY[key].lightBg : ROLE_BADGE_BY_KEY[key].darkBg;

  return {
    // Quiet v4 root semantic tokens (`globals.css` pairs `--primary` / `--primaryHover` with `--inverse`)
    '--bg': isLight ? palette.surface : palette.canvas,
    '--fg': palette.textPrimary,
    '--chrome': palette.panel,
    '--panel': palette.panel,
    '--box': isLight ? '#f3f4f6' : '#26282c',
    '--hover': palette.hover,
    '--current': palette.selectedBg,
    '--line': palette.border,
    '--stroke': palette.borderStrong,
    '--primary': palette.primary,
    '--inverse': palette.inverse,
    '--primaryHover': palette.primaryHover,
    '--sub': palette.textSecondary,
    '--mut': palette.textSubtle,
    '--key': palette.selectedInk,
    '--rail': palette.rail,
    '--railFg': palette.textSecondary,
    '--active': palette.selectedBg,
    '--activeInk': palette.selectedInk,
    '--warn': palette.warn,
    '--warnBg': palette.warnBg,
    '--warnLine': palette.warnLine,
    '--good': palette.good,
    '--goodBg': palette.goodBg,
    '--goodLine': palette.goodLine,
    '--bad': palette.bad,
    '--badBg': palette.badBg,
    '--badLine': palette.badLine,
    '--info': palette.info,
    '--infoBg': palette.infoBg,
    '--ai': palette.ai,
    '--aiBg': palette.aiBg,
    '--hi': isLight ? '#a7dcd8' : '#71b9b7',
    '--extra': isLight ? '#286776' : '#97d2db',
    '--extraBg': isLight ? '#e4f4f4' : '#213637',
    '--s1': isLight ? '#716fb9' : '#8c8bce',
    '--s2': isLight ? '#4f62bc' : '#7386cb',
    '--s3': isLight ? '#6e9ecc' : '#7eadd4',
    '--s4': isLight ? '#79c9c2' : '#73c2ba',
    '--s5': isLight ? '#7973be' : '#9086c7',
    '--s6': isLight ? '#c3bee8' : '#d5c6ea',
    '--fill': palette.primary,
    '--muted': palette.textSubtle,
    '--amber': palette.warn,
    '--ok': palette.good,
    '--blue': palette.selectedInk,
    '--red': palette.bad,

    // Unified --wb30-* tokens
    '--wb30-rail': palette.rail,
    '--wb30-panel': palette.panel,
    '--wb30-bg': isLight ? palette.surface : palette.canvas,
    '--wb30-surface': palette.surface,
    '--wb30-text': palette.textPrimary,
    '--wb30-muted': palette.textSecondary,
    '--wb30-subtle': palette.textSubtle,
    '--wb30-accent': palette.primary,
    '--wb30-brand': palette.solidPrimary,
    '--wb30-selected': palette.selectedBg,
    '--wb30-badge': isLight ? '#e5eafa' : '#353f64',
    '--wb30-line': palette.border,
    '--wb30-outline': palette.borderStrong,
    '--wb30-hover': palette.hover,
    '--wb30-focus': palette.primary,
    '--wb30-violet': roleInk('chief_of_staff'),
    '--wb30-violet-bg': roleBg('chief_of_staff'),
    '--wb30-blue': roleInk('researcher'),
    '--wb30-blue-bg': roleBg('researcher'),
    '--wb30-green': roleInk('requirements_specialist'),
    '--wb30-green-bg': roleBg('requirements_specialist'),
    '--wb30-orange': roleInk('engineer'),
    '--wb30-orange-bg': roleBg('engineer'),
    '--wb30-pink': roleInk('release_specialist'),
    '--wb30-pink-bg': roleBg('release_specialist'),

    // Unified --home-* tokens (`home.module.css` uses `--home-subtle` strictly as a background surface)
    '--home-bg': palette.canvas,
    '--home-card': palette.cardBg,
    '--home-highlight': palette.highlightBorder,
    '--home-text': palette.textPrimary,
    '--home-muted': palette.textSecondary,
    '--home-subtle': palette.subtleBg,
    '--home-subtle-text': palette.textSubtle,
    '--home-accent': palette.primary,
    '--home-accent-soft': palette.selectedBg,
    '--home-primary': isLight ? palette.solidPrimaryHover : palette.solidPrimary,
    '--home-on-primary': palette.primaryInk,
    '--home-border': palette.border,
    '--home-line': palette.border,
    '--home-warm': palette.warn,
    '--home-warm-bg': palette.warnBg,
    '--home-green': palette.good,
    '--home-green-bg': palette.goodBg,
    '--home-error': palette.bad,

    // Unified --chat-* tokens (`chat.module.css` pairs `--chat-primary` with `--chat-primary-text`)
    '--chat-bg': palette.canvas,
    '--chat-card': palette.surface,
    '--chat-text': palette.textPrimary,
    '--chat-muted': palette.textSecondary,
    '--chat-quiet': palette.textSubtle,
    '--chat-accent': palette.primary,
    '--chat-primary': isLight ? palette.solidPrimaryHover : palette.solidPrimary,
    '--chat-primary-text': palette.primaryInk,
    '--chat-border': palette.border,
    '--chat-line': palette.border,
    '--chat-hover': palette.hover,
    '--chat-chip': palette.panel,
    '--chat-user-bg': palette.chatUserBg,
    '--chat-user-text': palette.chatUserText,

    // Unified --p1-* tokens (`plane1-cockpit.css` pairs `--p1-primary`/`--p1-primary-hover` with `--p1-primary-fg`)
    '--p1-bg': isLight ? palette.surface : palette.canvas,
    '--p1-surface': palette.panel,
    '--p1-panel': palette.surface,
    '--p1-fg': palette.textPrimary,
    '--p1-sub-fg': palette.textSecondary,
    '--p1-muted-fg': palette.textSubtle,
    '--p1-accent': palette.primary,
    '--p1-primary': palette.solidPrimary,
    '--p1-primary-fg': palette.primaryInk,
    '--p1-primary-hover': palette.solidPrimaryHover,
    '--p1-border': palette.border,
    '--p1-border-strong': palette.borderStrong,
    '--p1-active': palette.selectedBg,
    '--p1-hover': palette.hover,
    '--p1-ring': palette.primary,
    '--p1-banner-warn-bg': palette.warnBg,
    '--p1-banner-warn-fg': palette.warn,
    '--p1-banner-warn-border': palette.warnLine,
    '--p1-pending-bg': palette.warnBg,
    '--p1-pending-fg': palette.warn,
    '--p1-pending-border': palette.warnLine,
    '--p1-approved-bg': palette.goodBg,
    '--p1-approved-fg': palette.good,
    '--p1-approved-border': palette.goodLine,
    '--p1-revoked-bg': palette.badBg,
    '--p1-revoked-fg': palette.bad,
    '--p1-revoked-border': palette.badLine,

    // Shared layout & interaction rulers
    '--layout-rail-width': `${LAYOUT_METRICS.desktopRailWidthPx}px`,
    '--layout-tree-width': `${LAYOUT_METRICS.desktopTreeWidthPx}px`,
    '--layout-drawer-width': `${LAYOUT_METRICS.desktopDrawerWidthPx}px`,
    '--layout-mobile-breakpoint': `${LAYOUT_METRICS.mobileBreakpointPx}px`,
    '--layout-touch-min': `${LAYOUT_METRICS.minTouchTargetPx}px`,
    '--layout-mobile-input-font-min': `${LAYOUT_METRICS.mobileInputMinFontSizePx}px`,
  };
}

export const LIGHT_CSS_VARIABLES: CssVariableMap = buildSemanticCssVariables(
  LIGHT_PALETTE_TOKENS,
  'light',
);

export const DARK_CSS_VARIABLES: CssVariableMap = buildSemanticCssVariables(
  DARK_PALETTE_TOKENS,
  'dark',
);

/**
 * Pure WCAG 2.1 relative luminance & exact unrounded contrast ratio helpers (zero DOM dependencies).
 */
export function parseHexRgb(hex: string): readonly [number, number, number] {
  const normalized = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) {
    throw new Error(`Expected 6-digit hex color, received: ${hex}`);
  }
  return [
    Number.parseInt(normalized.slice(0, 2), 16),
    Number.parseInt(normalized.slice(2, 4), 16),
    Number.parseInt(normalized.slice(4, 6), 16),
  ] as const;
}

export function computeRelativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  const linearize = (channel: number): number => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/**
 * Returns the exact unrounded WCAG 2.1 contrast ratio (never pre-rounded before threshold checks).
 */
export function computeContrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = computeRelativeLuminance(foregroundHex);
  const l2 = computeRelativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function meetsWcagAA(
  foregroundHex: string,
  backgroundHex: string,
  largeText = false,
): boolean {
  const threshold = largeText ? 3.0 : 4.5;
  return computeContrastRatio(foregroundHex, backgroundHex) >= threshold;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function renderDeclarations(vars: CssVariableMap, indent: string, colorScheme: ThemeMode): string {
  // Locale-independent UTF-16 code-unit sort guarantees identical bytes across all LANG/LC_ALL environments
  const keys = Object.keys(vars).sort(compareCodeUnits);
  const lines = keys.map((key) => `${indent}${key}: ${vars[key]};`);
  lines.push(`${indent}color-scheme: ${colorScheme};`);
  return lines.join('\n');
}

/**
 * Deterministic single-source CSS renderer used by `scripts/generate-design-tokens.mjs`.
 * Output is byte-for-byte identical across repeated invocations and across all OS locales.
 */
export function renderDesignTokensCss(): string {
  return [
    '/*',
    ' * GENERATED FILE — DO NOT EDIT DIRECTLY.',
    ` * Source: contracts/design-tokens.ts (${DESIGN_TOKENS_VERSION})`,
    ' * Generator: node scripts/generate-design-tokens.mjs',
    ' */',
    '',
    ':root {',
    renderDeclarations(LIGHT_CSS_VARIABLES, '  ', 'light'),
    '}',
    '',
    '@media (prefers-color-scheme: dark) {',
    "  :root:not([data-theme='light']) {",
    renderDeclarations(DARK_CSS_VARIABLES, '    ', 'dark'),
    '  }',
    '}',
    '',
    ":root[data-theme='dark'] {",
    renderDeclarations(DARK_CSS_VARIABLES, '  ', 'dark'),
    '}',
    '',
  ].join('\n');
}
