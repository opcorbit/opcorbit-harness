/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Preload clock-shift guard for deterministic time-travel testing (`--import`).
 *
 * When `OPCORBIT_TIME_TRAVEL_DAYS` is set to a non-zero finite number (e.g. `400`),
 * this module wraps `globalThis.Date` BEFORE Vitest / `@sinonjs/fake-timers` loads:
 * - `new Date()` and `Date.now()` return real wall-clock time + offsetMs.
 * - `Date()` (called without `new`) returns the shifted timestamp string.
 * - `new Date(x)`, `new Date(y, m, ...)`, `Date.parse`, `Date.UTC`, `instanceof Date`,
 *   `Object.prototype.toString`, `util.types.isDate`, and `structuredClone` preserve
 *   100% native Date semantics.
 * - Timers (`setTimeout`, `setInterval`, event loop) are NEVER frozen.
 * - Explicit `vi.useFakeTimers()` + `vi.setSystemTime(...)` works as expected, and
 *   `vi.useRealTimers()` restores `ShiftedDate` (never silently reverting to unshifted
 *   wall-clock time).
 * - Inline `worker_threads.Worker(..., { eval: true })` isolates also receive the same
 *   `ShiftedDate` offset so cross-isolate heartbeats remain clock-coherent under shift.
 */

import { syncBuiltinESMExports } from 'node:module';
import workerThreads from 'node:worker_threads';

const DAY_MS = 86_400_000;
const STATE_SYMBOL = Symbol.for('opcorbit.timeTravelState');

function applyShiftedDateToGlobal(days, offsetMs) {
  const sym = Symbol.for('opcorbit.timeTravelState');
  if (globalThis[sym]?.installed) {
    return globalThis[sym];
  }

  const NativeDate = globalThis.Date;

  function ShiftedDate(...args) {
    if (!new.target) {
      return new NativeDate(NativeDate.now() + offsetMs).toString();
    }
    const target = new.target === ShiftedDate ? NativeDate : new.target;
    if (args.length === 0) {
      return Reflect.construct(NativeDate, [NativeDate.now() + offsetMs], target);
    }
    return Reflect.construct(NativeDate, args, target);
  }

  Object.setPrototypeOf(ShiftedDate, NativeDate);
  Object.defineProperties(ShiftedDate, {
    prototype: {
      value: NativeDate.prototype,
      writable: false,
      enumerable: false,
      configurable: false,
    },
    name: {
      value: 'Date',
      writable: false,
      enumerable: false,
      configurable: true,
    },
    length: {
      value: 7,
      writable: false,
      enumerable: false,
      configurable: true,
    },
    now: {
      value: function now() {
        return NativeDate.now() + offsetMs;
      },
      writable: true,
      enumerable: false,
      configurable: true,
    },
    parse: {
      value: NativeDate.parse,
      writable: true,
      enumerable: false,
      configurable: true,
    },
    UTC: {
      value: NativeDate.UTC,
      writable: true,
      enumerable: false,
      configurable: true,
    },
  });

  Object.defineProperty(globalThis, 'Date', {
    value: ShiftedDate,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  const state = Object.freeze({
    installed: true,
    days,
    offsetMs,
    realNow: () => NativeDate.now(),
    ShiftedDate,
  });

  Object.defineProperty(globalThis, sym, {
    value: state,
    writable: false,
    enumerable: false,
    configurable: false,
  });

  return state;
}

function patchEvalWorkers(days, offsetMs) {
  const OriginalWorker = workerThreads.Worker;
  if (!OriginalWorker || OriginalWorker[STATE_SYMBOL]) {
    return;
  }

  const workerBootstrapPrefix = `(${applyShiftedDateToGlobal.toString()})(${JSON.stringify(days)}, ${JSON.stringify(offsetMs)});\n`;

  class TimeTravelWorker extends OriginalWorker {
    constructor(filename, options) {
      if (options && options.eval === true && typeof filename === 'string') {
        super(workerBootstrapPrefix + filename, options);
      } else {
        super(filename, options);
      }
    }
  }

  Object.defineProperty(TimeTravelWorker, STATE_SYMBOL, {
    value: true,
    enumerable: false,
  });

  workerThreads.Worker = TimeTravelWorker;
  syncBuiltinESMExports();
}

function installTimeTravelClock() {
  const existing = globalThis[STATE_SYMBOL];
  if (existing?.installed) {
    return existing;
  }

  const rawDays = process.env.OPCORBIT_TIME_TRAVEL_DAYS;
  if (rawDays === undefined || rawDays.trim() === '') {
    return null;
  }

  const days = Number(rawDays);
  if (!Number.isFinite(days)) {
    throw new Error(
      `Invalid OPCORBIT_TIME_TRAVEL_DAYS value "${rawDays}": expected a finite number`,
    );
  }
  if (days === 0) {
    return null;
  }

  const offsetMs = Math.trunc(days * DAY_MS);
  const state = applyShiftedDateToGlobal(days, offsetMs);
  patchEvalWorkers(days, offsetMs);
  return state;
}

export const timeTravelState = installTimeTravelClock();
export { STATE_SYMBOL as TIME_TRAVEL_STATE_SYMBOL };
