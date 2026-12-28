import { CronParseError } from './types.js';

export interface ParsedCronExpression {
  readonly raw: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly dayOfMonthWildcard: boolean;
  readonly dayOfWeekWildcard: boolean;
}

export interface ZonedDateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly dayOfWeek: number;
  readonly hour: number;
  readonly minute: number;
  readonly wallClockKey: string;
}

const MONTH_ALIASES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_ALIASES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const WEEKDAY_SHORT_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const FIXED_OFFSET_MS_BY_TZ: Record<string, number> = {
  'Asia/Shanghai': 8 * 60 * 60 * 1000,
  PRC: 8 * 60 * 60 * 1000,
  UTC: 0,
  'Etc/UTC': 0,
  GMT: 0,
};

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function parseFieldAtom(
  rawToken: string,
  min: number,
  max: number,
  aliases: Record<string, number> | undefined,
  fieldName: string,
): number {
  const upper = rawToken.trim().toUpperCase();
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, upper)) {
    return aliases[upper]!;
  }
  if (!/^\d+$/.test(upper)) {
    throw new CronParseError(
      `Invalid ${fieldName} token "${rawToken}" in cron expression`,
    );
  }
  const value = Number.parseInt(upper, 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CronParseError(
      `Out-of-range ${fieldName} value "${rawToken}" (expected ${min}-${max})`,
    );
  }
  return value;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  fieldName: string,
  aliases?: Record<string, number>,
  normalizeValue?: (value: number) => number,
): { values: Set<number>; isWildcard: boolean } {
  const trimmed = field.trim();
  if (trimmed.length === 0) {
    throw new CronParseError(`Empty ${fieldName} field in cron expression`);
  }

  const isWildcard = trimmed === '*';
  const values = new Set<number>();
  const addValue = (v: number): void => {
    values.add(normalizeValue ? normalizeValue(v) : v);
  };

  for (const part of trimmed.split(',')) {
    const segment = part.trim();
    if (segment.length === 0) {
      throw new CronParseError(
        `Empty list element in ${fieldName} field "${field}"`,
      );
    }

    const slashParts = segment.split('/');
    if (slashParts.length > 2) {
      throw new CronParseError(
        `Invalid step syntax "${segment}" in ${fieldName} field`,
      );
    }

    const rangeSpec = slashParts[0]!;
    const stepSpec = slashParts[1];
    let step = 1;
    if (stepSpec !== undefined) {
      if (!/^\d+$/.test(stepSpec)) {
        throw new CronParseError(
          `Invalid step "${stepSpec}" in ${fieldName} field`,
        );
      }
      step = Number.parseInt(stepSpec, 10);
      if (!Number.isInteger(step) || step <= 0) {
        throw new CronParseError(
          `Step must be a positive integer in ${fieldName} field, got "${stepSpec}"`,
        );
      }
    }

    if (rangeSpec === '*') {
      for (let v = min; v <= max; v += step) {
        addValue(v);
      }
      continue;
    }

    if (rangeSpec.includes('-')) {
      const bounds = rangeSpec.split('-');
      if (bounds.length !== 2) {
        throw new CronParseError(
          `Invalid range "${rangeSpec}" in ${fieldName} field`,
        );
      }
      const start = parseFieldAtom(bounds[0]!, min, max, aliases, fieldName);
      const end = parseFieldAtom(bounds[1]!, min, max, aliases, fieldName);
      if (start > end) {
        throw new CronParseError(
          `Inverted range "${rangeSpec}" in ${fieldName} field`,
        );
      }
      for (let v = start; v <= end; v += step) {
        addValue(v);
      }
      continue;
    }

    const single = parseFieldAtom(rangeSpec, min, max, aliases, fieldName);
    if (stepSpec !== undefined) {
      for (let v = single; v <= max; v += step) {
        addValue(v);
      }
    } else {
      addValue(single);
    }
  }

  if (values.size === 0) {
    throw new CronParseError(
      `Field ${fieldName} ("${field}") produced no valid schedule values`,
    );
  }

  return { values, isWildcard };
}

/**
 * Parses a standard 5-field cron expression:
 * `<minute 0-59> <hour 0-23> <day-of-month 1-31> <month 1-12> <day-of-week 0-7>`.
 */
export function parseCronExpression(expression: string): ParsedCronExpression {
  const normalized = expression.trim().replace(/\s+/g, ' ');
  const parts = normalized.split(' ');
  if (parts.length !== 5) {
    throw new CronParseError(
      `Expected standard 5-field cron expression, got ${parts.length} fields: "${expression}"`,
    );
  }

  const minuteField = parseCronField(parts[0]!, 0, 59, 'minute');
  const hourField = parseCronField(parts[1]!, 0, 23, 'hour');
  const domField = parseCronField(parts[2]!, 1, 31, 'day-of-month');
  const monthField = parseCronField(parts[3]!, 1, 12, 'month', MONTH_ALIASES);
  const dowField = parseCronField(
    parts[4]!,
    0,
    7,
    'day-of-week',
    DOW_ALIASES,
    (v) => (v === 7 ? 0 : v),
  );

  return {
    raw: normalized,
    minutes: minuteField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monthField.values,
    daysOfWeek: dowField.values,
    dayOfMonthWildcard: domField.isWildcard,
    dayOfWeekWildcard: dowField.isWildcard,
  };
}

function getOrCreateFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = FORMATTER_CACHE.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      throw new CronParseError(`Invalid IANA timezone: "${timeZone}"`);
    }
    FORMATTER_CACHE.set(timeZone, formatter);
  }
  return formatter;
}

export function assertValidTimeZone(timeZone: string): void {
  if (!timeZone || timeZone.trim().length === 0) {
    throw new CronParseError('Timezone must be a non-empty IANA identifier');
  }
  if (Object.prototype.hasOwnProperty.call(FIXED_OFFSET_MS_BY_TZ, timeZone)) {
    return;
  }
  getOrCreateFormatter(timeZone);
}

/**
 * Extracts local calendar/clock components for any UTC timestamp in an IANA
 * timezone, with an exact zero-DST fast path for Asia/Shanghai (UTC+8) and UTC.
 */
export function getZonedDateTimeParts(
  utcMs: number,
  timeZone: string,
): ZonedDateTimeParts {
  const fixedOffsetMs = FIXED_OFFSET_MS_BY_TZ[timeZone];
  if (fixedOffsetMs !== undefined) {
    const shifted = new Date(utcMs + fixedOffsetMs);
    const year = shifted.getUTCFullYear();
    const month = shifted.getUTCMonth() + 1;
    const day = shifted.getUTCDate();
    const dayOfWeek = shifted.getUTCDay();
    const hour = shifted.getUTCHours();
    const minute = shifted.getUTCMinutes();
    return {
      year,
      month,
      day,
      dayOfWeek,
      hour,
      minute,
      wallClockKey: `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}`,
    };
  }

  const formatter = getOrCreateFormatter(timeZone);
  const formatted = formatter.formatToParts(new Date(utcMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let dayOfWeek = 0;
  let hour = 0;
  let minute = 0;

  for (const part of formatted) {
    switch (part.type) {
      case 'year':
        year = Number.parseInt(part.value, 10);
        break;
      case 'month':
        month = Number.parseInt(part.value, 10);
        break;
      case 'day':
        day = Number.parseInt(part.value, 10);
        break;
      case 'weekday': {
        const mapped = WEEKDAY_SHORT_MAP[part.value];
        if (mapped === undefined) {
          throw new CronParseError(
            `Unexpected weekday token "${part.value}" for timezone "${timeZone}"`,
          );
        }
        dayOfWeek = mapped;
        break;
      }
      case 'hour': {
        const rawHour = Number.parseInt(part.value, 10);
        hour = rawHour === 24 ? 0 : rawHour;
        break;
      }
      case 'minute':
        minute = Number.parseInt(part.value, 10);
        break;
      default:
        break;
    }
  }

  return {
    year,
    month,
    day,
    dayOfWeek,
    hour,
    minute,
    wallClockKey: `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}`,
  };
}

export function matchesCronParts(
  parsed: ParsedCronExpression,
  parts: ZonedDateTimeParts,
): boolean {
  if (!parsed.months.has(parts.month)) {
    return false;
  }
  if (!parsed.hours.has(parts.hour)) {
    return false;
  }
  if (!parsed.minutes.has(parts.minute)) {
    return false;
  }

  const domMatch = parsed.daysOfMonth.has(parts.day);
  const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);

  // Standard Vixie Cron semantics: when both DOM and DOW are restricted, either satisfies.
  if (!parsed.dayOfMonthWildcard && !parsed.dayOfWeekWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

export function matchesCronAt(
  parsed: ParsedCronExpression,
  utcMs: number,
  timeZone: string,
): boolean {
  return matchesCronParts(parsed, getZonedDateTimeParts(utcMs, timeZone));
}

const MINUTE_MS = 60_000;

/**
 * Enumerates all exact minute-boundary UTC timestamps strictly within `(afterMs, upToMs]`
 * matching `parsed` in `timeZone`. Deduplicates identical local wall-clock slots so DST
 * fall-back transitions never double-schedule a single local minute.
 */
export function enumerateCronSlots(
  parsed: ParsedCronExpression,
  timeZone: string,
  afterMs: number,
  upToMs: number,
  maxSlots = 100_000,
): number[] {
  assertValidTimeZone(timeZone);
  if (upToMs <= afterMs) {
    return [];
  }

  const startMinuteMs = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const endMinuteMs = Math.floor(upToMs / MINUTE_MS) * MINUTE_MS;
  if (startMinuteMs > endMinuteMs) {
    return [];
  }

  const isFixedOffset = Object.prototype.hasOwnProperty.call(
    FIXED_OFFSET_MS_BY_TZ,
    timeZone,
  );
  const seenWallClockKeys = isFixedOffset ? null : new Set<string>();
  const results: number[] = [];

  let cursorMs = startMinuteMs;
  while (cursorMs <= endMinuteMs) {
    const parts = getZonedDateTimeParts(cursorMs, timeZone);

    if (!parsed.months.has(parts.month)) {
      if (isFixedOffset) {
        const remainingMinutesInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
        cursorMs += remainingMinutesInDay * MINUTE_MS;
        continue;
      }
      cursorMs += MINUTE_MS;
      continue;
    }

    const domMatch = parsed.daysOfMonth.has(parts.day);
    const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);
    const dayMatches =
      !parsed.dayOfMonthWildcard && !parsed.dayOfWeekWildcard
        ? domMatch || dowMatch
        : domMatch && dowMatch;

    if (!dayMatches) {
      if (isFixedOffset) {
        const remainingMinutesInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
        cursorMs += remainingMinutesInDay * MINUTE_MS;
        continue;
      }
      cursorMs += MINUTE_MS;
      continue;
    }

    if (!parsed.hours.has(parts.hour)) {
      if (isFixedOffset) {
        cursorMs += (60 - parts.minute) * MINUTE_MS;
        continue;
      }
      cursorMs += MINUTE_MS;
      continue;
    }

    if (parsed.minutes.has(parts.minute)) {
      if (seenWallClockKeys === null) {
        results.push(cursorMs);
      } else if (!seenWallClockKeys.has(parts.wallClockKey)) {
        seenWallClockKeys.add(parts.wallClockKey);
        results.push(cursorMs);
      }
      if (results.length >= maxSlots) {
        break;
      }
    }

    cursorMs += MINUTE_MS;
  }

  return results;
}

export interface CronWindowSummary {
  /** Exact latest matching slot strictly within `(afterMs, upToMs]`, or `null` if none. */
  readonly latestSlotMs: number | null;
  /** Exact number of matching slots strictly before `latestSlotMs` within `(afterMs, latestSlotMs)`. */
  readonly earlierCount: number;
  /** Bounded preview of earlier missed slot timestamps (for audit telemetry without memory blowup). */
  readonly earlierSampleSlots: readonly number[];
}

function dayMatchesCron(
  parsed: ParsedCronExpression,
  parts: ZonedDateTimeParts,
): boolean {
  const domMatch = parsed.daysOfMonth.has(parts.day);
  const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);
  return !parsed.dayOfMonthWildcard && !parsed.dayOfWeekWildcard
    ? domMatch || dowMatch
    : domMatch && dowMatch;
}

/**
 * Finds the exact latest matching UTC minute strictly within `(afterMs, upToMs]`
 * by searching backward from `upToMs`. Never truncates regardless of sleep duration
 * (e.g. per-minute cron sleeping across multiple months resolves in O(1)).
 */
export function findLatestCronSlot(
  parsed: ParsedCronExpression,
  timeZone: string,
  afterMs: number,
  upToMs: number,
): number | null {
  assertValidTimeZone(timeZone);
  if (upToMs <= afterMs) {
    return null;
  }

  const startMinuteMs = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const endMinuteMs = Math.floor(upToMs / MINUTE_MS) * MINUTE_MS;
  if (startMinuteMs > endMinuteMs) {
    return null;
  }

  const isFixedOffset = Object.prototype.hasOwnProperty.call(
    FIXED_OFFSET_MS_BY_TZ,
    timeZone,
  );

  let cursorMs = endMinuteMs;
  while (cursorMs >= startMinuteMs) {
    const parts = getZonedDateTimeParts(cursorMs, timeZone);

    if (!parsed.months.has(parts.month) || !dayMatchesCron(parsed, parts)) {
      if (isFixedOffset) {
        const elapsedMinutesInDay = parts.hour * 60 + parts.minute + 1;
        cursorMs -= elapsedMinutesInDay * MINUTE_MS;
        continue;
      }
      cursorMs -= MINUTE_MS;
      continue;
    }

    if (!parsed.hours.has(parts.hour)) {
      if (isFixedOffset) {
        cursorMs -= (parts.minute + 1) * MINUTE_MS;
        continue;
      }
      cursorMs -= MINUTE_MS;
      continue;
    }

    if (parsed.minutes.has(parts.minute)) {
      // For DST fall-back repeated wall-clock minutes, prefer the first UTC
      // occurrence within the window so backward and forward evaluation agree.
      if (!isFixedOffset) {
        const oneHourEarlierMs = cursorMs - 60 * MINUTE_MS;
        if (
          oneHourEarlierMs >= startMinuteMs &&
          getZonedDateTimeParts(oneHourEarlierMs, timeZone).wallClockKey ===
            parts.wallClockKey
        ) {
          return oneHourEarlierMs;
        }
      }
      return cursorMs;
    }

    cursorMs -= MINUTE_MS;
  }

  return null;
}

/**
 * Counts exact cron matches within `[startMinuteMs, endMinuteMs]` in O(days)
 * for fixed-offset timezones (e.g. Asia/Shanghai, UTC) without materializing
 * every slot in memory, plus exact deduplicated counting for DST zones.
 */
function countCronSlotsExact(
  parsed: ParsedCronExpression,
  timeZone: string,
  startMinuteMs: number,
  endMinuteMs: number,
  maxSampleSlots: number,
): { count: number; sampleSlots: number[] } {
  if (startMinuteMs > endMinuteMs) {
    return { count: 0, sampleSlots: [] };
  }

  const isFixedOffset = Object.prototype.hasOwnProperty.call(
    FIXED_OFFSET_MS_BY_TZ,
    timeZone,
  );
  const sampleSlots: number[] = [];

  if (isFixedOffset) {
    const fixedOffsetMs = FIXED_OFFSET_MS_BY_TZ[timeZone]!;
    const slotsPerMatchingDay = parsed.hours.size * parsed.minutes.size;
    let count = 0;
    let cursorMs = startMinuteMs;

    while (cursorMs <= endMinuteMs) {
      const parts = getZonedDateTimeParts(cursorMs, timeZone);
      const localDayStartUtcMs =
        Math.floor((cursorMs + fixedOffsetMs) / (24 * 60 * MINUTE_MS)) *
          (24 * 60 * MINUTE_MS) -
        fixedOffsetMs;
      const localDayEndUtcMs = localDayStartUtcMs + 24 * 60 * MINUTE_MS - MINUTE_MS;

      if (!parsed.months.has(parts.month) || !dayMatchesCron(parsed, parts)) {
        cursorMs = localDayEndUtcMs + MINUTE_MS;
        continue;
      }

      // Fast-path full matching calendar days once sample buffer is satisfied
      if (
        cursorMs === localDayStartUtcMs &&
        localDayEndUtcMs <= endMinuteMs &&
        sampleSlots.length >= maxSampleSlots
      ) {
        count += slotsPerMatchingDay;
        cursorMs = localDayEndUtcMs + MINUTE_MS;
        continue;
      }

      if (!parsed.hours.has(parts.hour)) {
        cursorMs += (60 - parts.minute) * MINUTE_MS;
        continue;
      }

      if (parsed.minutes.has(parts.minute)) {
        count += 1;
        if (sampleSlots.length < maxSampleSlots) {
          sampleSlots.push(cursorMs);
        }
      }
      cursorMs += MINUTE_MS;
    }

    return { count, sampleSlots };
  }

  const seenWallClockKeys = new Set<string>();
  let count = 0;
  for (let cursorMs = startMinuteMs; cursorMs <= endMinuteMs; cursorMs += MINUTE_MS) {
    const parts = getZonedDateTimeParts(cursorMs, timeZone);
    if (!matchesCronParts(parsed, parts)) {
      continue;
    }
    if (seenWallClockKeys.has(parts.wallClockKey)) {
      continue;
    }
    seenWallClockKeys.add(parts.wallClockKey);
    count += 1;
    if (sampleSlots.length < maxSampleSlots) {
      sampleSlots.push(cursorMs);
    }
  }
  return { count, sampleSlots };
}

/**
 * Summarizes all due cron slots strictly within `(afterMs, upToMs]` without
 * any 100,000-slot truncation limit. Guarantees exact `latestSlotMs <= upToMs`
 * even after multi-month sleeps on per-minute schedules.
 */
export function summarizeCronWindow(
  parsed: ParsedCronExpression,
  timeZone: string,
  afterMs: number,
  upToMs: number,
  maxSampleSlots = 50,
): CronWindowSummary {
  const latestSlotMs = findLatestCronSlot(parsed, timeZone, afterMs, upToMs);
  if (latestSlotMs === null) {
    return {
      latestSlotMs: null,
      earlierCount: 0,
      earlierSampleSlots: [],
    };
  }

  const startMinuteMs = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const earlierEndMs = latestSlotMs - MINUTE_MS;
  const { count, sampleSlots } = countCronSlotsExact(
    parsed,
    timeZone,
    startMinuteMs,
    earlierEndMs,
    maxSampleSlots,
  );

  return {
    latestSlotMs,
    earlierCount: count,
    earlierSampleSlots: sampleSlots,
  };
}

/**
 * Finds the next matching UTC timestamp strictly after `afterMs`.
 */
export function getNextCronSlot(
  parsed: ParsedCronExpression,
  timeZone: string,
  afterMs: number,
  maxSearchDays = 366 * 4,
): number | null {
  const upToMs = afterMs + maxSearchDays * 24 * 60 * MINUTE_MS;
  const slots = enumerateCronSlots(parsed, timeZone, afterMs, upToMs, 1);
  return slots[0] ?? null;
}
