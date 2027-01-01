import { IsoTimestampSchema } from '@contracts/identity';
import { z } from 'zod';

// Validate calendar, time and offset before JS can normalize an impossible date.
// Persist UTC as required by the contracts, preserving existing Z timestamps.
export const PolicyTimestampSchema = z.iso.datetime({ offset: true })
  .transform((value) => value.endsWith('Z') ? value : new Date(Date.parse(value)).toISOString())
  .pipe(IsoTimestampSchema);

export function parseTimestampMs(value: string): number {
  const parsed = PolicyTimestampSchema.safeParse(value);
  return parsed.success ? Date.parse(parsed.data) : NaN;
}

export function parseClockMs(value?: Date | string): number {
  if (value === undefined) return Date.now();
  if (!(value instanceof Date)) return parseTimestampMs(value);
  try {
    const ms = Date.prototype.getTime.call(value);
    return Number.isFinite(ms) ? ms : NaN;
  } catch {
    return NaN;
  }
}
