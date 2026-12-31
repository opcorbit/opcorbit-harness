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
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import workerThreads from 'node:worker_threads';

const DAY_MS = 86_400_000;
const STATE_SYMBOL = Symbol.for('opcorbit.timeTravelState');
const PRELOAD_PATH = fileURLToPath(import.meta.url);
const INITIAL_CWD = process.cwd();

// Strict Worker-allowed Node CLI flags that are safe to forward from `process.execArgv`
// when a caller omits `options.execArgv`. Process-level V8/debug/eval flags such as
// `--max-old-space-size`, `--max-semi-space-size`, `--expose-gc`, `--prof`, `-e`, etc.
// are intentionally excluded because Node 24 rejects them in explicit Worker `execArgv`
// (`ERR_WORKER_INVALID_EXEC_ARGV`).
const WORKER_SAFE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--unhandled-rejections',
  '--disable-warning',
  '--dns-result-order',
  '--input-type',
  '--redirect-warnings',
]);

const WORKER_SAFE_BOOL_FLAGS = new Set([
  '--enable-source-maps',
  '--no-warnings',
  '--trace-warnings',
  '--no-deprecation',
  '--throw-deprecation',
  '--trace-deprecation',
  '--trace-uncaught',
  '--pending-deprecation',
  '--preserve-symlinks',
  '--preserve-symlinks-main',
  '--no-addons',
  '--experimental-strip-types',
  '--no-experimental-strip-types',
  '--experimental-transform-types',
  '--no-experimental-transform-types',
  '--experimental-vm-modules',
  '--experimental-detect-module',
  '--no-experimental-detect-module',
  '--experimental-require-module',
  '--no-experimental-require-module',
  '--experimental-import-meta-resolve',
]);

const SKIPPED_VALUE_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '--max-old-space-size',
  '--max-semi-space-size',
  '--max-http-header-size',
  '--inspect-port',
  '--cpu-prof-dir',
  '--cpu-prof-name',
  '--cpu-prof-interval',
  '--heap-prof-dir',
  '--heap-prof-name',
  '--heap-prof-interval',
  '--title',
  '--diagnostic-dir',
  '--report-dir',
  '--report-filename',
  '--report-signal',
  '--test-name-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--watch-path',
]);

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

function isPreloadSpecifier(specifier) {
  if (typeof specifier !== 'string' || specifier.length === 0) {
    return false;
  }
  if (specifier === PRELOAD_PATH) {
    return true;
  }
  try {
    if (specifier.startsWith('file://')) {
      return fileURLToPath(specifier) === PRELOAD_PATH;
    }
    return (
      path.resolve(specifier) === PRELOAD_PATH ||
      path.resolve(INITIAL_CWD, specifier) === PRELOAD_PATH
    );
  } catch {
    return false;
  }
}

function hasPreloadRequireFlag(execArgv) {
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if ((arg === '--require' || arg === '-r') && isPreloadSpecifier(execArgv[i + 1])) {
      return true;
    }
    if (arg.startsWith('--require=') && isPreloadSpecifier(arg.slice('--require='.length))) {
      return true;
    }
    if (arg.startsWith('-r=') && isPreloadSpecifier(arg.slice('-r='.length))) {
      return true;
    }
  }
  return false;
}

function extractWorkerSafeInheritedExecArgv(argv) {
  const safe = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string' || !arg.startsWith('-')) {
      continue;
    }

    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (!WORKER_SAFE_VALUE_FLAGS.has(flag)) {
        continue;
      }
      // Deduplicate our own preload (injected once as `--require PRELOAD_PATH` below).
      if (
        (flag === '--import' || flag === '--require' || flag === '-r') &&
        isPreloadSpecifier(val)
      ) {
        continue;
      }
      safe.push(arg);
      continue;
    }

    if (WORKER_SAFE_BOOL_FLAGS.has(arg)) {
      safe.push(arg);
      continue;
    }

    if (WORKER_SAFE_VALUE_FLAGS.has(arg)) {
      const nextVal = argv[i + 1];
      if (nextVal !== undefined) {
        i++;
        if (
          (arg === '--import' || arg === '--require' || arg === '-r') &&
          isPreloadSpecifier(nextVal)
        ) {
          continue;
        }
        safe.push(arg, nextVal);
      }
      continue;
    }

    if (SKIPPED_VALUE_FLAGS.has(arg)) {
      // Consume paired value of skipped process-level flags (e.g. `--max-old-space-size 512`, `-e code`).
      if (i + 1 < argv.length) {
        i++;
      }
    }
  }
  return safe;
}

function buildTimeTravelWorkerOptions(options, days) {
  const nextOptions = options ? { ...options } : {};
  if (options && options.execArgv !== undefined) {
    if (Array.isArray(options.execArgv)) {
      const explicitExecArgv = [...options.execArgv];
      if (!hasPreloadRequireFlag(explicitExecArgv)) {
        explicitExecArgv.push('--require', PRELOAD_PATH);
      }
      nextOptions.execArgv = explicitExecArgv;
    }
  } else {
    const inheritedExecArgv = extractWorkerSafeInheritedExecArgv(process.execArgv);
    if (!hasPreloadRequireFlag(inheritedExecArgv)) {
      inheritedExecArgv.push('--require', PRELOAD_PATH);
    }
    nextOptions.execArgv = inheritedExecArgv;
  }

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
