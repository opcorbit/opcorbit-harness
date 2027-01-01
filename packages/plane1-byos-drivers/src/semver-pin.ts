import { ByosDriverError } from './errors';
import type { ByosDriverId, CliVersionSpec, ParsedSemver } from './types';

export const DEFAULT_CLI_VERSION_SPECS: Readonly<
  Record<ByosDriverId, CliVersionSpec>
> = Object.freeze({
  agy: Object.freeze({
    driverId: 'agy',
    supportedVersionRange: '>=1.6.0 <2.0.0-0',
    pinnedBaseline: '1.6.4',
    supportedProtocols: Object.freeze(['stream-json', 'acp'] as const),
    acpProtocolVersion: 1,
  }),
  codex: Object.freeze({
    driverId: 'codex',
    supportedVersionRange: '>=0.100.0-0 <1.0.0-0',
    pinnedBaseline: '0.180.0-alpha.5.1',
    supportedProtocols: Object.freeze(['jsonl'] as const),
  }),
  grok: Object.freeze({
    driverId: 'grok',
    supportedVersionRange: '>=1.0.100 <2.0.0-0 || >=2.0.0 <3.0.0-0',
    pinnedBaseline: '2.0.25',
    supportedProtocols: Object.freeze(['stream-json'] as const),
  }),
});

const SEMVER_CORE_REGEX =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const DRIVER_VERSION_LINE_PATTERNS: Readonly<Record<ByosDriverId, RegExp>> = {
  agy: /^(?:agy\s+)?v?([0-9]\S*)/,
  codex: /^codex(?:-cli)?\s+v?([0-9]\S*)/,
  grok: /^grok(?:-cli)?\s+v?([0-9]\S*)/,
};

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const match = SEMVER_CORE_REGEX.exec(trimmed);
  if (!match || !match[1] || !match[2] || !match[3]) {
    return null;
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease: (string | number)[] = [];
  for (const part of match[4]?.split('.') ?? []) {
    if (!/^\d+$/.test(part)) {
      prerelease.push(part);
      continue;
    }
    const number = Number(part);
    if (!Number.isSafeInteger(number) || String(number) !== part) return null;
    prerelease.push(number);
  }
  return {
    major,
    minor,
    patch,
    prerelease,
    raw: trimmed,
  };
}

export function parseCliVersionOutput(
  driverId: ByosDriverId,
  rawOutput: string,
): ParsedSemver | null {
  const firstLine = rawOutput.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return null;
  const match = DRIVER_VERSION_LINE_PATTERNS[driverId].exec(firstLine);
  if (!match || !match[1]) return null;
  return parseSemver(match[1]);
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (aHasPre && !bHasPre) return -1;
  if (!aHasPre && bHasPre) return 1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const aPart = a.prerelease[i];
    const bPart = b.prerelease[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNum = typeof aPart === 'number';
    const bNum = typeof bPart === 'number';
    if (aNum && bNum) return aPart < bPart ? -1 : 1;
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return String(aPart) < String(bPart) ? -1 : 1;
  }
  return 0;
}

function satisfiesComparator(version: ParsedSemver, token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return true;

  if (trimmed.startsWith('^')) {
    const base = parseSemver(trimmed.slice(1));
    if (!base) return false;
    if (compareSemver(version, base) < 0) return false;
    const upper: ParsedSemver =
      base.major > 0
        ? { major: base.major + 1, minor: 0, patch: 0, prerelease: [0], raw: '' }
        : base.minor > 0
          ? { major: 0, minor: base.minor + 1, patch: 0, prerelease: [0], raw: '' }
          : { major: 0, minor: 0, patch: base.patch + 1, prerelease: [0], raw: '' };
    return compareSemver(version, upper) < 0;
  }

  if (trimmed.startsWith('~')) {
    const base = parseSemver(trimmed.slice(1));
    if (!base) return false;
    if (compareSemver(version, base) < 0) return false;
    const upper: ParsedSemver = {
      major: base.major,
      minor: base.minor + 1,
      patch: 0,
      prerelease: [0],
      raw: '',
    };
    return compareSemver(version, upper) < 0;
  }

  const match = /^(>=|<=|>|<|=)?(.+)$/.exec(trimmed);
  if (!match || !match[2]) return false;
  const op = match[1] ?? '=';
  const target = parseSemver(match[2]);
  if (!target) return false;

  const cmp = compareSemver(version, target);
  switch (op) {
    case '>=':
      return cmp >= 0;
    case '<=':
      return cmp <= 0;
    case '>':
      return cmp > 0;
    case '<':
      return cmp < 0;
    case '=':
      return cmp === 0;
    default:
      return false;
  }
}

export function satisfiesVersionRange(
  version: ParsedSemver,
  rangeExpr: string,
): boolean {
  const orGroups = rangeExpr
    .split('||')
    .map((group) => group.trim())
    .filter(Boolean);
  if (orGroups.length === 0) return false;

  return orGroups.some((group) => {
    const comparators = group.split(/\s+/).filter(Boolean);
    return comparators.every((comp) => satisfiesComparator(version, comp));
  });
}

export function assertCliVersionSupported(
  driverId: ByosDriverId,
  rawVersionOutput: string,
  versionSpec: CliVersionSpec = DEFAULT_CLI_VERSION_SPECS[driverId],
): ParsedSemver {
  const parsed = parseCliVersionOutput(driverId, rawVersionOutput);
  if (!parsed) {
    throw new ByosDriverError(
      'ERR_CLI_VERSION_UNSUPPORTED',
      `Unable to parse version output for "${driverId}" CLI (expected pinned range ${versionSpec.supportedVersionRange})`,
      {
        driverId,
        httpStatus: 503,
        details: {
          driverId,
          supportedVersionRange: versionSpec.supportedVersionRange,
        },
      },
    );
  }

  if (!satisfiesVersionRange(parsed, versionSpec.supportedVersionRange)) {
    throw new ByosDriverError(
      'ERR_CLI_VERSION_UNSUPPORTED',
      `CLI "${driverId}" version ${parsed.raw} is outside pinned supportedVersionRange "${versionSpec.supportedVersionRange}"`,
      {
        driverId,
        httpStatus: 503,
        details: {
          driverId,
          detectedVersion: parsed.raw,
          supportedVersionRange: versionSpec.supportedVersionRange,
          pinnedBaseline: versionSpec.pinnedBaseline,
        },
      },
    );
  }

  return parsed;
}
