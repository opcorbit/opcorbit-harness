import type { TextStyle } from 'react-native';

/**
 * Quiet v4 Mobile Design Tokens
 * Ported faithfully from DESIGN.md & src/ui/theme/tokens.css (UI/UX V6 · review-v6-164).
 */
export interface QuietV4Palette {
  mode: 'light' | 'dark';
  bg: string;
  fg: string;
  chrome: string;
  panel: string;
  box: string;
  hover: string;
  current: string;
  line: string;
  stroke: string;
  primary: string;
  inverse: string;
  primaryHover: string;
  sub: string;
  mut: string;
  key: string;
  rail: string;
  railFg: string;
  active: string;
  activeInk: string;
  warn: string;
  warnBg: string;
  warnLine: string;
  good: string;
  goodBg: string;
  goodLine: string;
  bad: string;
  badBg: string;
  badLine: string;
  info: string;
  infoBg: string;
  ai: string;
  aiBg: string;
  hi: string;
  extra: string;
  extraBg: string;
}

export const QUIET_V4_LIGHT: QuietV4Palette = {
  mode: 'light',
  bg: '#ffffff',
  fg: '#202124',
  chrome: '#f7f8f9',
  panel: '#fbfbfc',
  box: '#f3f4f6',
  hover: '#eff0f3',
  current: '#e6eaf9',
  line: '#ebedf0',
  stroke: '#dddfe5',
  primary: '#455bc4',
  inverse: '#ffffff',
  primaryHover: '#3649aa',
  sub: '#42454c',
  mut: '#646870',
  key: '#344ba9',
  rail: '#f1f2f5',
  railFg: '#575d68',
  active: '#e6eaf9',
  activeInk: '#344ba9',
  warn: '#885118',
  warnBg: '#fcf2df',
  warnLine: '#f5e6cb',
  good: '#236347',
  goodBg: '#e7f5ee',
  goodLine: '#d2ebdf',
  bad: '#a43140',
  badBg: '#fcebed',
  badLine: '#f5d8dd',
  info: '#345786',
  infoBg: '#eaf1fb',
  ai: '#635185',
  aiBg: '#f0ecf8',
  hi: '#a7dcd8',
  extra: '#286776',
  extraBg: '#e4f4f4',
};

export const QUIET_V4_DARK: QuietV4Palette = {
  mode: 'dark',
  bg: '#1b1c1f',
  fg: '#ecedf1',
  chrome: '#151618',
  panel: '#191a1d',
  box: '#26282c',
  hover: '#25272e',
  current: '#29314e',
  line: '#2e3035',
  stroke: '#3c3f47',
  primary: '#a6b6ff',
  inverse: '#171f47',
  primaryHover: '#bdc8ff',
  sub: '#c8cad0',
  mut: '#a0a5ae',
  key: '#b4c2ff',
  rail: '#111214',
  railFg: '#a9adb7',
  active: '#29314e',
  activeInk: '#b4c2ff',
  warn: '#ebbe7a',
  warnBg: '#372b1e',
  warnLine: '#4f3c25',
  good: '#8cd6b4',
  goodBg: '#17332a',
  goodLine: '#244e3e',
  bad: '#f2a0ab',
  badBg: '#3d232a',
  badLine: '#552f39',
  info: '#abc6f8',
  infoBg: '#222f46',
  ai: '#c5b4ed',
  aiBg: '#30293f',
  hi: '#71b9b7',
  extra: '#97d2db',
  extraBg: '#213637',
};

export const SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
} as const;

export const RADIUS = {
  sm: 7,
  md: 10,
  lg: 14,
  pill: 999,
} as const;

/**
 * F07 & DESIGN.md mobile guardrail: minimum 44pt tap target for interactive controls.
 */
export const MIN_TAP_TARGET = 44 as const;

export const TABULAR_NUMS: TextStyle = {
  fontVariant: ['tabular-nums'],
};

export function getQuietV4Palette(scheme: 'light' | 'dark'): QuietV4Palette {
  return scheme === 'dark' ? QUIET_V4_DARK : QUIET_V4_LIGHT;
}
