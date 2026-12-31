#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * +400-Day Time-Travel Smoke Gate (`pnpm run test:time-travel`):
 *
 * Preloads `scripts/lib/time-travel-preload.mjs` via `NODE_OPTIONS="--import ..."`
 * BEFORE Vitest and `@sinonjs/fake-timers` initialize, shifting `Date.now()`,
 * `new Date()`, and `Date()` forward by +400 days (crossing month & year boundaries)
 * without freezing timers or the event loop.
 *
 * Scope:
 * - Runs all pure unit, contract, HTTP, fault, isolation, recovery, and device tests
 *   across the root workspace AND all `@opcorbit/plane1-*` workspace packages.
 * - Explicitly unsets live PostgreSQL connection env vars and excludes ONLY the
 *   documented live-PG `NOW()` / real-time C01 busy-wait latency suites below so
 *   Node-shifted timestamps never collide with unshifted external PostgreSQL `NOW()`.
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PRELOAD_PATH = path.resolve(__dirname, 'lib', 'time-travel-preload.mjs');
const DEFAULT_OFFSET_DAYS = 400;

/**
 * Transparent exclusion list for suites that depend on unshifted external
 * PostgreSQL `NOW()` or real-time C01 busy-wait millisecond latency benchmarks.
 */
const EXCLUDED_INTEGRATION_SUITES = [
  {
    glob: 'tests/integration/**',
    reason: 'Live PostgreSQL 18 DDL/NOW() cross-client integration suites (DB clock is external to Node preload)',
  },
  {
    glob: 'tests/unit/w0-a-advisory-lock-socket-drop.test.ts',
    reason: 'Live PostgreSQL advisory lock / socket-drop integration test',
  },
  {
    glob: 'tests/unit/w1-s1/l0-invalidation-sql.test.ts',
    reason: 'Live PostgreSQL L0 SQL invalidation suite using DB-side NOW()',
  },
  {
    glob: 'tests/recovery/pg18-isolated-recovery.test.ts',
    reason: 'Live PostgreSQL 18 isolated recovery integration test',
  },
  {
    glob: 'tests/unit/w1-s2/commands-dispatch.test.ts',
    reason: 'Live PostgreSQL command/lease dispatch integration test using DB-side NOW()',
  },
  {
    glob: 'tests/unit/w1-s2/control-plane-c01.test.ts',
    reason: 'Live PostgreSQL control_epochs + C01 real-time latency integration suite',
  },
  {
    glob: 'tests/faults/c01-revocation-block.test.ts',
    reason: 'Real-time C01 out-of-event-loop busy-wait P95<=100ms latency benchmark',
  },
];

const LIVE_PG_ENV_VARS = [
  'DATABASE_URL',
  'DATABASE_URL_TEST',
  'CONTROL_DATABASE_URL_TEST',
  'IP01_TEST_DATABASE_URL',
  'K1_REQUIRE_PG',
];

function buildShiftedEnv(days) {
  const env = { ...process.env };
  for (const key of LIVE_PG_ENV_VARS) {
    delete env[key];
  }
  env.OPCORBIT_TIME_TRAVEL_DAYS = String(days);
  const importFlag = `--import ${pathToFileURL(PRELOAD_PATH).href}`;
  env.NODE_OPTIONS = env.NODE_OPTIONS
    ? `${env.NODE_OPTIONS} ${importFlag}`
    : importFlag;
  return env;
}

function runStep(label, command, args, env) {
  console.log(`\n[test:time-travel] ${label}`);
  execFileSync(command, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env,
  });
}

function main() {
  const rawDays = process.env.OPCORBIT_TIME_TRAVEL_DAYS;
  const days =
    rawDays !== undefined && rawDays.trim() !== ''
      ? Number(rawDays)
      : DEFAULT_OFFSET_DAYS;

  if (!Number.isFinite(days) || days < 399) {
    throw new Error(
      `[test:time-travel] Expected OPCORBIT_TIME_TRAVEL_DAYS >= 399, got "${rawDays ?? days}"`,
    );
  }

  const shiftedEnv = buildShiftedEnv(days);

  console.log(
    `[test:time-travel] Active clock shift: +${days} days via --import ${path.relative(REPO_ROOT, PRELOAD_PATH)}`,
  );
  console.log('[test:time-travel] Excluded live-PG / real-time C01 suites:');
  for (const { glob, reason } of EXCLUDED_INTEGRATION_SUITES) {
    console.log(`  - ${glob}: ${reason}`);
  }

  // 1. Self-verify clock shift, fake-timer override, and real-timer restoration invariants
  runStep(
    '1/3 Preload & fake-timer restoration self-check (+400d)',
    'pnpm',
    ['exec', 'vitest', 'run', 'tests/unit/clock-determinism/time-travel-guard.test.ts'],
    shiftedEnv,
  );

  // 2. Root workspace pure unit/contract/http/fault/isolation/recovery/device tests
  const rootVitestArgs = ['exec', 'vitest', 'run'];
  for (const { glob } of EXCLUDED_INTEGRATION_SUITES) {
    rootVitestArgs.push('--exclude', glob);
  }
  runStep(
    '2/3 Root workspace tests (+400d)',
    'pnpm',
    rootVitestArgs,
    shiftedEnv,
  );

  // 3. All @opcorbit/plane1-* workspace packages
  runStep(
    '3/3 @opcorbit/plane1-* workspace package tests (+400d)',
    'pnpm',
    ['--filter', '@opcorbit/plane1-*', '--workspace-concurrency=1', 'run', 'test'],
    shiftedEnv,
  );

  console.log(
    `\n[test:time-travel] PASS: Root + @opcorbit/plane1-* suites succeeded under +${days}-day clock shift.`,
  );
}

main();
