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
 * - `new Date().constructor === Date` and `new Date().constructor.now()` preserve
 *   the shifted clock (never leaking back to unshifted NativeDate).
 * - `new Date(x)`, `new Date(y, m, ...)`, `Date.parse`, `Date.UTC`, `instanceof Date`,
 *   `Object.prototype.toString`, `util.types.isDate`, `structuredClone`, and
 *   `class SubDate extends Date {}` preserve 100% native Date semantics.
 * - Timers (`setTimeout`, `setInterval`, event loop) are NEVER frozen.
 * - Explicit `vi.useFakeTimers()` + `vi.setSystemTime(...)` works as expected, and
 *   `vi.useRealTimers()` restores `ShiftedDate` (never silently reverting to unshifted
 *   wall-clock time).
 * - Inline `worker_threads.Worker(..., { eval: true })` isolates also receive the same
 *   `ShiftedDate` offset, injected strictly AFTER any `#!` hashbang line and leading
 *   directive prologue (such as `"use strict";`) so strict mode and hashbang scripts
 *   behave identically.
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

/**
 * Inserts `snippet` into an eval Worker source string strictly AFTER any optional
 * UTF-8 BOM, `#!` hashbang line, leading comments/whitespace, and ES directive
 * prologue statements (e.g., `"use strict";`).
 */
export function injectAfterHashbangAndPrologue(source, snippet) {
  let idx = 0;
  const len = source.length;

  // 1. Optional UTF-8 BOM
  if (source.charCodeAt(0) === 0xfeff) {
    idx = 1;
  }

  // 2. Optional hashbang line (`#!...\n`)
  if (source.startsWith('#!', idx)) {
    const lf = source.indexOf('\n', idx);
    if (lf === -1) {
      return `${source}\n${snippet}`;
    }
    idx = lf + 1;
  }

  const skipWsAndComments = (pos) => {
    let p = pos;
    let sawLineTerminator = false;
    while (p < len) {
      const ch = source[p];
      const next = source[p + 1];
      if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\u00a0') {
        p++;
        continue;
      }
      if (ch === '\r' || ch === '\n' || ch === '\u2028' || ch === '\u2029') {
        sawLineTerminator = true;
        p++;
        continue;
      }
      if (ch === '/' && next === '/') {
        p += 2;
        while (
          p < len &&
          source[p] !== '\n' &&
          source[p] !== '\r' &&
          source[p] !== '\u2028' &&
          source[p] !== '\u2029'
        ) {
          p++;
        }
        continue;
      }
      if (ch === '/' && next === '*') {
        const end = source.indexOf('*/', p + 2);
        if (end === -1) return { pos: len, sawLineTerminator };
        for (let k = p + 2; k < end; k++) {
          const c = source[k];
          if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') {
            sawLineTerminator = true;
          }
        }
        p = end + 2;
        continue;
      }
      break;
    }
    return { pos: p, sawLineTerminator };
  };

  // 3. Advance past all leading directive prologue expression statements
  let insertionPoint = idx;
  while (idx < len) {
    const before = skipWsAndComments(idx);
    const p = before.pos;
    if (p >= len) break;
    const quote = source[p];
    if (quote !== '"' && quote !== "'") break;

    // Scan string literal to its closing quote
    let q = p + 1;
    let closed = false;
    while (q < len) {
      const ch = source[q];
      if (ch === '\\') {
        q += 2;
        continue;
      }
      if (ch === quote) {
        q++;
        closed = true;
        break;
      }
      if (ch === '\n' || ch === '\r') {
        break;
      }
      q++;
    }
    if (!closed) break;

    // Directive statement MUST be terminated by `;`, a line terminator, or EOF
    // (never by operators like `+`, `.`, `:`, `(`, etc.)
    const after = skipWsAndComments(q);
    if (after.pos < len && source[after.pos] === ';') {
      idx = after.pos + 1;
      insertionPoint = idx;
      continue;
    }
    if (after.sawLineTerminator || after.pos >= len) {
      idx = after.pos;
      insertionPoint = idx;
      continue;
    }
    break;
  }

  const prefix = source.slice(0, insertionPoint);
  const suffix = source.slice(insertionPoint);
  const needsLeadingNewline =
    prefix.length > 0 && !prefix.endsWith('\n') && !prefix.endsWith('\r');
  return `${prefix}${needsLeadingNewline ? '\n' : ''}${snippet}${suffix}`;
}

function patchEvalWorkers(days, offsetMs) {
  const OriginalWorker = workerThreads.Worker;
  if (!OriginalWorker || OriginalWorker[STATE_SYMBOL]) {
    return;
  }

  const workerBootstrapSnippet = `(${applyShiftedDateToGlobal.toString()})(${JSON.stringify(days)}, ${JSON.stringify(offsetMs)});\n`;

  class TimeTravelWorker extends OriginalWorker {
    constructor(filename, options) {
      if (options && options.eval === true && typeof filename === 'string') {
        super(injectAfterHashbangAndPrologue(filename, workerBootstrapSnippet), options);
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
