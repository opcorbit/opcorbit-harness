import { execFile } from 'node:child_process';
import type {
  QuotaBucketId,
  QuotaBucketReading,
  QuotaCollectOptions,
  QuotaCollectionResult,
  QuotaCollector,
  QuotaProviderFamily,
  QuotaSourceCli,
  QuotaWindowKind,
} from './types.ts';

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const ONE_DAY_MS = 24 * 60 * 60 * 1000;
export const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_COLLECTOR_TIMEOUT_MS = 5_000;

export interface CliCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export type CliCommandRunner = (
  binary: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<CliCommandResult>;

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 100) return 100;
  return Math.round(value * 100) / 100;
}

function windowDurationFor(window: QuotaWindowKind): number {
  switch (window) {
    case '5h':
      return FIVE_HOURS_MS;
    case 'daily':
      return ONE_DAY_MS;
    case 'weekly':
      return ONE_WEEK_MS;
    default:
      return FIVE_HOURS_MS;
  }
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

function inferWindowKind(raw: string | undefined): QuotaWindowKind {
  const lower = (raw ?? '').toLowerCase();
  if (
    lower.includes('5h') ||
    lower.includes('5-hour') ||
    lower.includes('five hour') ||
    lower.includes('five_hour') ||
    lower.includes('primary')
  ) {
    return '5h';
  }
  if (
    lower.includes('week') ||
    lower.includes('7d') ||
    lower.includes('secondary')
  ) {
    return 'weekly';
  }
  if (lower.includes('day') || lower.includes('24h') || lower.includes('daily')) {
    return 'daily';
  }
  return 'custom';
}

function inferAgyBucketIdentity(
  bucketIdRaw: string | undefined,
  groupName: string | undefined,
  bucketName: string | undefined,
  windowRaw: string | undefined,
): {
  bucketId: QuotaBucketId;
  providerFamily: QuotaProviderFamily;
  window: QuotaWindowKind;
} {
  const idLower = (bucketIdRaw ?? '').trim().toLowerCase();
  const groupLower = (groupName ?? '').toLowerCase();
  const nameLower = (bucketName ?? '').toLowerCase();
  const window = inferWindowKind(windowRaw ?? bucketIdRaw ?? bucketName);

  const is3p =
    idLower.startsWith('3p') ||
    idLower.includes('claude') ||
    idLower.includes('anthropic') ||
    groupLower.includes('claude') ||
    groupLower.includes('gpt') ||
    groupLower.includes('3p') ||
    groupLower.includes('third');

  const providerFamily: QuotaProviderFamily = is3p ? '3p' : 'gemini';

  if (
    idLower === 'gemini-5h' ||
    idLower === 'gemini-weekly' ||
    idLower === '3p-5h' ||
    idLower === '3p-weekly'
  ) {
    return {
      bucketId: idLower as QuotaBucketId,
      providerFamily,
      window: idLower.endsWith('weekly') ? 'weekly' : '5h',
    };
  }

  const suffix = window === 'weekly' ? 'weekly' : window === '5h' ? '5h' : window;
  return {
    bucketId: `${providerFamily}-${suffix}` as QuotaBucketId,
    providerFamily,
    window,
  };
}

function extractPercentFromRecord(
  obj: Record<string, unknown>,
): { usedPercent: number; remainingPercent: number } | null {
  if (typeof obj.remaining_fraction === 'number' && Number.isFinite(obj.remaining_fraction)) {
    const remaining = clampPercent(obj.remaining_fraction * 100);
    return { usedPercent: clampPercent(100 - remaining), remainingPercent: remaining };
  }
  if (typeof obj.used_fraction === 'number' && Number.isFinite(obj.used_fraction)) {
    const used = clampPercent(obj.used_fraction * 100);
    return { usedPercent: used, remainingPercent: clampPercent(100 - used) };
  }
  if (typeof obj.used_percent === 'number' && Number.isFinite(obj.used_percent)) {
    const used = clampPercent(obj.used_percent);
    return { usedPercent: used, remainingPercent: clampPercent(100 - used) };
  }
  if (typeof obj.usedPercent === 'number' && Number.isFinite(obj.usedPercent)) {
    const used = clampPercent(obj.usedPercent);
    return { usedPercent: used, remainingPercent: clampPercent(100 - used) };
  }
  if (typeof obj.remaining_percent === 'number' && Number.isFinite(obj.remaining_percent)) {
    const remaining = clampPercent(obj.remaining_percent);
    return { usedPercent: clampPercent(100 - remaining), remainingPercent: remaining };
  }
  if (typeof obj.remainingPercent === 'number' && Number.isFinite(obj.remainingPercent)) {
    const remaining = clampPercent(obj.remainingPercent);
    return { usedPercent: clampPercent(100 - remaining), remainingPercent: remaining };
  }
  if (
    typeof obj.used === 'number' &&
    typeof obj.limit === 'number' &&
    obj.limit > 0 &&
    Number.isFinite(obj.used) &&
    Number.isFinite(obj.limit)
  ) {
    const used = clampPercent((obj.used / obj.limit) * 100);
    return { usedPercent: used, remainingPercent: clampPercent(100 - used) };
  }
  return null;
}

/**
 * Parses `agy usage --json` output into structured per-bucket readings.
 * Distinguishes `gemini-5h`, `gemini-weekly`, `3p-5h`, and `3p-weekly` buckets.
 */
export function parseAgyUsageJson(
  raw: string,
  collectedAt: Date = new Date(),
): QuotaBucketReading[] {
  const collectedIso = collectedAt.toISOString();
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Empty output from agy usage --json');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(
      `Invalid JSON from agy usage --json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Unexpected non-object payload from agy usage --json');
  }

  const root = parsed as Record<string, unknown>;
  const results: QuotaBucketReading[] = [];
  const seen = new Set<string>();

  const pushReading = (reading: QuotaBucketReading) => {
    if (seen.has(reading.bucketId)) return;
    seen.add(reading.bucketId);
    results.push(reading);
  };

  // Format 1 (official `agy usage --json`): command.data.groups[].buckets[]
  const command = root.command as Record<string, unknown> | undefined;
  const data = (command?.data ?? root.data ?? root) as Record<string, unknown>;
  const groups = Array.isArray(data?.groups) ? data.groups : [];

  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const groupObj = g as Record<string, unknown>;
    const groupName = typeof groupObj.name === 'string' ? groupObj.name : undefined;
    const buckets = Array.isArray(groupObj.buckets) ? groupObj.buckets : [];
    for (const b of buckets) {
      if (!b || typeof b !== 'object') continue;
      const bucketObj = b as Record<string, unknown>;
      const pct = extractPercentFromRecord(bucketObj);
      if (!pct) continue;
      const identity = inferAgyBucketIdentity(
        typeof bucketObj.id === 'string' ? bucketObj.id : undefined,
        groupName,
        typeof bucketObj.name === 'string' ? bucketObj.name : undefined,
        typeof bucketObj.window === 'string' ? bucketObj.window : undefined,
      );
      pushReading({
        bucketId: identity.bucketId,
        providerFamily: identity.providerFamily,
        sourceCli: 'agy',
        window: identity.window,
        usedPercent: pct.usedPercent,
        remainingPercent: pct.remainingPercent,
        resetAt: normalizeIsoTimestamp(
          bucketObj.reset_time ?? bucketObj.resetAt ?? bucketObj.resets_at,
        ),
        windowDurationMs: windowDurationFor(identity.window),
        label:
          typeof bucketObj.name === 'string'
            ? `${groupName ? `${groupName} · ` : ''}${bucketObj.name}`
            : undefined,
        collectedAt: collectedIso,
      });
    }
  }

  // Format 2 (flat buckets array): { buckets: [...] }
  if (results.length === 0 && Array.isArray(data?.buckets)) {
    for (const b of data.buckets) {
      if (!b || typeof b !== 'object') continue;
      const bucketObj = b as Record<string, unknown>;
      const pct = extractPercentFromRecord(bucketObj);
      if (!pct) continue;
      const identity = inferAgyBucketIdentity(
        typeof bucketObj.id === 'string'
          ? bucketObj.id
          : typeof bucketObj.bucketId === 'string'
            ? bucketObj.bucketId
            : undefined,
        typeof bucketObj.group === 'string' ? bucketObj.group : undefined,
        typeof bucketObj.name === 'string' ? bucketObj.name : undefined,
        typeof bucketObj.window === 'string' ? bucketObj.window : undefined,
      );
      pushReading({
        bucketId: identity.bucketId,
        providerFamily: identity.providerFamily,
        sourceCli: 'agy',
        window: identity.window,
        usedPercent: pct.usedPercent,
        remainingPercent: pct.remainingPercent,
        resetAt: normalizeIsoTimestamp(
          bucketObj.reset_time ?? bucketObj.resetAt ?? bucketObj.resets_at,
        ),
        windowDurationMs: windowDurationFor(identity.window),
        label: typeof bucketObj.name === 'string' ? bucketObj.name : undefined,
        collectedAt: collectedIso,
      });
    }
  }

  // Format 3 (TSV fallback inside `response` field)
  if (results.length === 0 && typeof root.response === 'string') {
    const lines = root.response
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const [groupCol, metricCol, pctCol, resetCol] = parts;
      const pctMatch = pctCol?.match(/(\d+(?:\.\d+)?)\s*%/);
      if (!pctMatch) continue;
      const numericPct = Number.parseFloat(pctMatch[1] ?? '0');
      const isRemaining = (metricCol ?? '').toLowerCase().includes('remaining');
      const remaining = isRemaining
        ? clampPercent(numericPct)
        : clampPercent(100 - numericPct);
      const used = clampPercent(100 - remaining);
      const identity = inferAgyBucketIdentity(undefined, groupCol, metricCol, metricCol);
      pushReading({
        bucketId: identity.bucketId,
        providerFamily: identity.providerFamily,
        sourceCli: 'agy',
        window: identity.window,
        usedPercent: used,
        remainingPercent: remaining,
        resetAt: normalizeIsoTimestamp(resetCol),
        windowDurationMs: windowDurationFor(identity.window),
        label: `${groupCol ?? ''} · ${metricCol ?? ''}`.trim(),
        collectedAt: collectedIso,
      });
    }
  }

  return results;
}

type TextPercentMeaning = 'used' | 'remaining';

function textPercentMeaning(label: string | undefined): TextPercentMeaning | undefined {
  if (label === undefined) return undefined;
  return label.toLowerCase() === 'used' ? 'used' : 'remaining';
}

function textPercentPrefix(gap: string): TextPercentMeaning | undefined {
  return textPercentMeaning(gap.match(/\b(used|remaining|left)\s*[:=]?\s*$/i)?.[1]);
}

function textPercentSuffix(gap: string): TextPercentMeaning | undefined {
  const match = gap.match(/^\s*(?:\(\s*(used|remaining|left)\s*\)|(used|remaining|left)\b(?!\s*[:=]))/i);
  return textPercentMeaning(match?.[1] ?? match?.[2]);
}

function combineTextPercentMeanings(
  before: TextPercentMeaning | undefined,
  after: TextPercentMeaning | undefined,
): TextPercentMeaning | 'unlabeled' | 'conflict' {
  if (before && after && before !== after) return 'conflict';
  return before ?? after ?? 'unlabeled';
}

function parseTextUsedPercent(line: string): number | null {
  const [first, second, extra] = line.matchAll(/([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*%/g);
  if (!first || extra) return null;

  const firstValue = Number(first[1]);
  if (!Number.isFinite(firstValue) || firstValue < 0) return null;

  const firstStart = first.index ?? 0;
  const firstEnd = firstStart + first[0].length;
  const beforeFirst = textPercentPrefix(line.slice(0, firstStart));

  if (!second) {
    const meaning = combineTextPercentMeanings(beforeFirst, textPercentSuffix(line.slice(firstEnd)));
    if (meaning === 'conflict') return null;
    return clampPercent(meaning === 'remaining' ? 100 - firstValue : firstValue);
  }

  const secondValue = Number(second[1]);
  if (firstValue > 100 || !(secondValue >= 0 && secondValue <= 100)) return null;
  if (Math.abs(firstValue + secondValue - 100) > 1e-9) return null;

  const secondStart = second.index ?? firstEnd;
  const secondEnd = secondStart + second[0].length;
  const between = line.slice(firstEnd, secondStart);
  const afterSecond = textPercentSuffix(line.slice(secondEnd));

  // A lone cue between the two values may attach to either one. Keep any
  // independent cues on the outside before using it to fill a missing meaning.
  const shared = textPercentMeaning(between.match(/^\s*(used|remaining|left)\s*$/i)?.[1]);
  const firstMeaning = shared
    ? beforeFirst ?? shared
    : combineTextPercentMeanings(beforeFirst, textPercentSuffix(between));
  const secondMeaning = shared
    ? afterSecond ?? shared
    : combineTextPercentMeanings(textPercentPrefix(between), afterSecond);

  if (firstMeaning === 'used' && secondMeaning === 'remaining') return clampPercent(firstValue);
  if (firstMeaning === 'remaining' && secondMeaning === 'used') return clampPercent(secondValue);
  return null;
}

export interface ParsedAuxiliaryUsage {
  readonly buckets: readonly QuotaBucketReading[];
  readonly unsupportedReason: string | null;
}

function parseGenericCliUsage(
  raw: string,
  sourceCli: 'grok' | 'codex',
  providerFamily: 'grok' | 'codex',
  collectedAt: Date,
): ParsedAuxiliaryUsage {
  const collectedIso = collectedAt.toISOString();
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      buckets: [],
      unsupportedReason: `${sourceCli} usage returned empty output`,
    };
  }

  // Detect explicit unsupported / interactive-only responses cleanly
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("can't show your plan's usage") ||
    lower.includes('run /usage inside') ||
    lower.includes('not supported') ||
    lower.includes('unknown command') ||
    lower.includes('unrecognized subcommand')
  ) {
    return {
      buckets: [],
      unsupportedReason: trimmed.split(/\r?\n/)[0]?.slice(0, 240) ?? trimmed,
    };
  }

  const buckets: QuotaBucketReading[] = [];
  const seen = new Set<string>();
  const addBucket = (reading: QuotaBucketReading) => {
    if (seen.has(reading.bucketId)) return;
    seen.add(reading.bucketId);
    buckets.push(reading);
  };

  // Attempt structured JSON parsing first
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const root =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;

      // Array of buckets or `buckets` / `windows` / `limits` property
      const listCandidate = Array.isArray(parsed)
        ? parsed
        : Array.isArray(root?.buckets)
          ? root.buckets
          : Array.isArray(root?.limits)
            ? root.limits
            : Array.isArray(root?.windows)
              ? root.windows
              : null;

      if (listCandidate) {
        for (const item of listCandidate) {
          if (!item || typeof item !== 'object') continue;
          const obj = item as Record<string, unknown>;
          const pct = extractPercentFromRecord(obj);
          if (!pct) continue;
          const rawId =
            typeof obj.id === 'string'
              ? obj.id
              : typeof obj.bucketId === 'string'
                ? obj.bucketId
                : typeof obj.name === 'string'
                  ? obj.name
                  : undefined;
          const win = inferWindowKind(
            typeof obj.window === 'string' ? obj.window : rawId,
          );
          const bucketId = (
            rawId && rawId.includes('-')
              ? rawId.toLowerCase()
              : `${providerFamily}-${win}`
          ) as QuotaBucketId;
          addBucket({
            bucketId,
            providerFamily,
            sourceCli,
            window: win,
            usedPercent: pct.usedPercent,
            remainingPercent: pct.remainingPercent,
            resetAt: normalizeIsoTimestamp(
              obj.reset_time ?? obj.resetAt ?? obj.resets_at,
            ),
            windowDurationMs: windowDurationFor(win),
            label: typeof obj.name === 'string' ? obj.name : undefined,
            collectedAt: collectedIso,
          });
        }
      }

      // Codex-style `rate_limits: { primary: {...}, secondary: {...} }`
      const rateLimits = (root?.rate_limits ?? root?.rateLimits ?? root) as
        | Record<string, unknown>
        | undefined;
      if (rateLimits && typeof rateLimits === 'object') {
        const namedEntries: Array<[string, QuotaWindowKind]> = [
          ['primary', '5h'],
          ['five_hour', '5h'],
          ['5h', '5h'],
          ['secondary', 'weekly'],
          ['weekly', 'weekly'],
          ['daily', 'daily'],
        ];
        for (const [key, defaultWin] of namedEntries) {
          const entry = rateLimits[key];
          if (!entry || typeof entry !== 'object') continue;
          const obj = entry as Record<string, unknown>;
          const pct = extractPercentFromRecord(obj);
          if (!pct) continue;
          const win =
            typeof obj.window === 'string'
              ? inferWindowKind(obj.window)
              : defaultWin;
          const windowDurationMs =
            typeof obj.window_minutes === 'number' && obj.window_minutes > 0
              ? obj.window_minutes * 60 * 1000
              : windowDurationFor(win);
          addBucket({
            bucketId: `${providerFamily}-${win}` as QuotaBucketId,
            providerFamily,
            sourceCli,
            window: win,
            usedPercent: pct.usedPercent,
            remainingPercent: pct.remainingPercent,
            resetAt: normalizeIsoTimestamp(
              obj.resets_at ?? obj.resetAt ?? obj.reset_time,
            ),
            windowDurationMs,
            label: `${providerFamily} ${win}`,
            collectedAt: collectedIso,
          });
        }
      }

      if (buckets.length > 0) {
        return { buckets, unsupportedReason: null };
      }
    } catch {
      // Fall through to structured text line parser
    }
  }

  // Fallback text line parser (e.g. "5h limit: 42% used (resets 2026-12-28T16:00:00Z)" or "weekly remaining: 70%")
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const usedPercent = parseTextUsedPercent(line);
    if (usedPercent === null) continue;
    const remainingPercent = clampPercent(100 - usedPercent);
    const win = inferWindowKind(line);
    const isoMatch = line.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/);
    addBucket({
      bucketId: `${providerFamily}-${win === 'custom' ? '5h' : win}` as QuotaBucketId,
      providerFamily,
      sourceCli,
      window: win === 'custom' ? '5h' : win,
      usedPercent,
      remainingPercent,
      resetAt: isoMatch ? normalizeIsoTimestamp(isoMatch[0]) : null,
      windowDurationMs: windowDurationFor(win === 'custom' ? '5h' : win),
      label: line.slice(0, 80),
      collectedAt: collectedIso,
    });
  }

  if (buckets.length === 0) {
    return {
      buckets: [],
      unsupportedReason: `Unable to parse ${sourceCli} usage output into quota buckets`,
    };
  }

  return { buckets, unsupportedReason: null };
}

export function parseGrokUsageOutput(
  raw: string,
  collectedAt: Date = new Date(),
): ParsedAuxiliaryUsage {
  return parseGenericCliUsage(raw, 'grok', 'grok', collectedAt);
}

export function parseCodexUsageOutput(
  raw: string,
  collectedAt: Date = new Date(),
): ParsedAuxiliaryUsage {
  return parseGenericCliUsage(raw, 'codex', 'codex', collectedAt);
}

export const defaultCliCommandRunner: CliCommandRunner = (
  binary,
  args,
  options,
) =>
  new Promise<CliCommandResult>((resolve) => {
    const child = execFile(
      binary,
      [...args],
      {
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            exitCode: 0,
            timedOut: false,
          });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string | null;
          code?: string | number;
        };
        const timedOut =
          Boolean(errObj.killed) ||
          errObj.code === 'ETIMEDOUT' ||
          errObj.code === 'ABORT_ERR';
        resolve({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          exitCode: typeof errObj.code === 'number' ? errObj.code : null,
          timedOut,
          errorCode: typeof errObj.code === 'string' ? errObj.code : undefined,
          errorMessage: errObj.message,
        });
      },
    );
    child.stdin?.end();
  });

export interface CliCollectorConfig {
  readonly binary?: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly runner?: CliCommandRunner;
}

export class AgyCliQuotaCollector implements QuotaCollector {
  readonly sourceCli: QuotaSourceCli = 'agy';
  private readonly binary: string;
  private readonly args: readonly string[];
  private readonly timeoutMs: number;
  private readonly runner: CliCommandRunner;

  constructor(config: CliCollectorConfig = {}) {
    this.binary = config.binary ?? 'agy';
    this.args = config.args ?? ['usage', '--json'];
    this.timeoutMs = config.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
    this.runner = config.runner ?? defaultCliCommandRunner;
  }

  async collect(options: QuotaCollectOptions = {}): Promise<QuotaCollectionResult> {
    const startedAt = Date.now();
    const collectedAt = new Date();
    const res = await this.runner(this.binary, this.args, {
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (res.timedOut) {
      return {
        sourceCli: 'agy',
        status: 'timeout',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason: `agy usage --json timed out after ${options.timeoutMs ?? this.timeoutMs}ms`,
      };
    }

    if (res.errorCode === 'ENOENT') {
      return {
        sourceCli: 'agy',
        status: 'unavailable',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason: `agy binary "${this.binary}" not found`,
      };
    }

    if (res.exitCode !== 0 && !res.stdout.trim()) {
      return {
        sourceCli: 'agy',
        status: 'degraded',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason:
          res.stderr.trim() ||
          res.errorMessage ||
          `agy usage --json exited with code ${String(res.exitCode)}`,
      };
    }

    try {
      const buckets = parseAgyUsageJson(res.stdout, collectedAt);
      if (buckets.length === 0) {
        return {
          sourceCli: 'agy',
          status: 'degraded',
          buckets: [],
          collectedAt: collectedAt.toISOString(),
          latencyMs,
          degradedReason: 'agy usage --json parsed 0 quota buckets',
        };
      }
      return {
        sourceCli: 'agy',
        status: 'ok',
        buckets,
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason: null,
      };
    } catch (err) {
      return {
        sourceCli: 'agy',
        status: 'degraded',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export class GrokCliQuotaCollector implements QuotaCollector {
  readonly sourceCli: QuotaSourceCli = 'grok';
  private readonly binary: string;
  private readonly args: readonly string[];
  private readonly timeoutMs: number;
  private readonly runner: CliCommandRunner;

  constructor(config: CliCollectorConfig = {}) {
    this.binary = config.binary ?? 'grok';
    this.args = config.args ?? ['usage'];
    this.timeoutMs = config.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
    this.runner = config.runner ?? defaultCliCommandRunner;
  }

  async collect(options: QuotaCollectOptions = {}): Promise<QuotaCollectionResult> {
    const startedAt = Date.now();
    const collectedAt = new Date();
    const res = await this.runner(this.binary, this.args, {
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (res.timedOut) {
      return {
        sourceCli: 'grok',
        status: 'timeout',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason: `grok usage timed out after ${options.timeoutMs ?? this.timeoutMs}ms`,
      };
    }

    if (res.errorCode === 'ENOENT') {
      return {
        sourceCli: 'grok',
        status: 'unavailable',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason: `grok binary "${this.binary}" not found`,
      };
    }

    const combined = res.stdout.trim() || res.stderr.trim();
    const parsed = parseGrokUsageOutput(combined, collectedAt);
    if (parsed.buckets.length === 0) {
      return {
        sourceCli: 'grok',
        status: 'degraded',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason:
          parsed.unsupportedReason ??
          res.errorMessage ??
          `grok usage unavailable (exit=${String(res.exitCode)})`,
      };
    }

    return {
      sourceCli: 'grok',
      status: 'ok',
      buckets: parsed.buckets,
      collectedAt: collectedAt.toISOString(),
      latencyMs,
      degradedReason: null,
    };
  }
}

export class CodexCliQuotaCollector implements QuotaCollector {
  readonly sourceCli: QuotaSourceCli = 'codex';
  private readonly binary: string;
  private readonly args: readonly string[];
  private readonly timeoutMs: number;
  private readonly runner: CliCommandRunner;

  constructor(config: CliCollectorConfig = {}) {
    this.binary = config.binary ?? 'codex';
    this.args = config.args ?? ['usage', '--json'];
    this.timeoutMs = config.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS;
    this.runner = config.runner ?? defaultCliCommandRunner;
  }

  async collect(options: QuotaCollectOptions = {}): Promise<QuotaCollectionResult> {
    const startedAt = Date.now();
    const collectedAt = new Date();
    const res = await this.runner(this.binary, this.args, {
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (res.timedOut) {
      return {
        sourceCli: 'codex',
        status: 'timeout',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason: `codex usage timed out after ${options.timeoutMs ?? this.timeoutMs}ms`,
      };
    }

    if (res.errorCode === 'ENOENT') {
      return {
        sourceCli: 'codex',
        status: 'unavailable',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason: `codex binary "${this.binary}" not found`,
      };
    }

    const combined = res.stdout.trim() || res.stderr.trim();
    const parsed = parseCodexUsageOutput(combined, collectedAt);
    if (parsed.buckets.length === 0) {
      return {
        sourceCli: 'codex',
        status: 'degraded',
        buckets: [],
        collectedAt: collectedAt.toISOString(),
        latencyMs,
        degradedReason:
          parsed.unsupportedReason ??
          res.errorMessage ??
          `codex usage unavailable (exit=${String(res.exitCode)})`,
      };
    }

    return {
      sourceCli: 'codex',
      status: 'ok',
      buckets: parsed.buckets,
      collectedAt: collectedAt.toISOString(),
      latencyMs,
      degradedReason: null,
    };
  }
}
