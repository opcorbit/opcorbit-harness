/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Live wall-clock `ClockPort` implementation for WB30 runtime production/preview execution.
 *
 * Reads real `Date.now()` (respecting Node preloaded time-travel shifts such as `+400d`)
 * and formats `todayDateString()` in the configured IANA timezone (default `Asia/Shanghai`).
 * `FixedClock` in `test-harness.ts` is reserved strictly for deterministic unit tests/fixtures
 * that pass an explicit `initialIso` or `clock`.
 */

import { WB30_DEFAULT_TIMEZONE } from './contracts.ts';
import type { ClockPort } from './ports.ts';

export class SystemClock implements ClockPort {
  readonly timezone: string;

  constructor(timezone: string = WB30_DEFAULT_TIMEZONE) {
    this.timezone = timezone;
  }

  nowMs(): number {
    return Date.now();
  }

  nowIso(): string {
    return new Date(Date.now()).toISOString();
  }

  todayDateString(tz: string = this.timezone): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(Date.now()));
  }
}
