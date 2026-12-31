/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Preload clock-shift guard for deterministic time-travel testing (`--import` / `--require`).
 *
 * When `OPCORBIT_TIME_TRAVEL_DAYS` is set to a non-zero finite number (e.g. `400`),
 * this module wraps `globalThis.Date` BEFORE Vitest / `@sinonjs/fake-timers` loads:
 * - `new Date()` and `Date.now()` return real wall-clock time + offsetMs.
 * - `Date()` (called without `new`) returns the shifted timestamp string.
 * - `new Date().constructor === Date` and `new Date().constructor.now()` preserve
 *   the shifted clock (never leaking back to unshifted NativeDate).
 * - `new Date(x)`, `new Date(y, m, ...)`, `Date.parse`, `Date.UTC`, `instanceof Date`,
 *   `Object.prototype.toString`, `util.types.isDate`, `structuredClone`, and
 *   `class SubDate extends Date {}` preserve 100% native Date semantics.
 * - Timers (`setTimeout`, `setInterval`, event loop) are NEVER frozen.
 * - Explicit `vi.useFakeTimers()` + `vi.setSystemTime(...)` works as expected, and
 *   `vi.useRealTimers()` restores `ShiftedDate` (never silently reverting to unshifted
 *   wall-clock time).
 * - Propagates time-travel into `worker_threads.Worker` isolates via Node 24's native
 *   `execArgv: ['--require', PRELOAD_PATH]` (synchronous `require(esm)`), requiring ZERO
 *   source-code rewriting so CJS/ESM, semicolon-less `"use strict"`, trailing comments,
 *   multiline expressions, `#!` hashbangs, static `import` statements, and `workerData`
 *   remain 100% untouched.
 */

import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import workerThreads from 'node:worker_threads';

const DAY_MS = 86_400_000;
const STATE_SYMBOL = Symbol.for('opcorbit.timeTravelState');
const PRELOAD_PATH = fileURLToPath(import.meta.url);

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

  // Ensure `new Date().constructor === Date` and `new Date().constructor.now()` stay shifted.
  Object.defineProperty(NativeDate.prototype, 'constructor', {
    value: ShiftedDate,
    writable: true,
    enumerable: false,
    configurable: true,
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

function hasPreloadRequireFlag(execArgv) {
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if ((arg === '--require' || arg === '-r') && execArgv[i + 1] === PRELOAD_PATH) {
      return true;
    }
    if (arg === `--require=${PRELOAD_PATH}` || arg === `-r=${PRELOAD_PATH}`) {
      return true;
    }
  }
  return false;
}

function buildTimeTravelWorkerOptions(options, days) {
  const nextOptions = options ? { ...options } : {};
  const baseExecArgv = Array.isArray(nextOptions.execArgv)
    ? [...nextOptions.execArgv]
    : [...process.execArgv];

  if (!hasPreloadRequireFlag(baseExecArgv)) {
    baseExecArgv.push('--require', PRELOAD_PATH);
  }
  nextOptions.execArgv = baseExecArgv;

  if (
    nextOptions.env &&
    nextOptions.env !== workerThreads.SHARE_ENV &&
    typeof nextOptions.env === 'object'
  ) {
    if (nextOptions.env.OPCORBIT_TIME_TRAVEL_DAYS === undefined) {
      nextOptions.env = {
        ...nextOptions.env,
        OPCORBIT_TIME_TRAVEL_DAYS: String(days),
      };
    }
  }

  return nextOptions;
}

function patchWorkers(days) {
  const OriginalWorker = workerThreads.Worker;
  if (!OriginalWorker || OriginalWorker[STATE_SYMBOL]) {
    return;
  }

  class TimeTravelWorker extends OriginalWorker {
    constructor(filename, options) {
      super(filename, buildTimeTravelWorkerOptions(options, days));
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
  patchWorkers(days);
  return state;
}

export const timeTravelState = installTimeTravelClock();
export { STATE_SYMBOL as TIME_TRAVEL_STATE_SYMBOL };
