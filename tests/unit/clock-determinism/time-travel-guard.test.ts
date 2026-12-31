import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { types as utilTypes } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { POST as deliverablesRoutePost } from '../../../app/api/v1/deliverables/route';
import { POST as redraftRoutePost } from '../../../app/api/v1/deliverables/[id]/redraft/route';
import {
  getReleaseStore,
  parseStrictUtcIsoTimestampMs,
  resetReleaseStore,
} from '@/domain/releases';
import { getArtifactVault, resetArtifactVault } from '@/artifacts';
import {
  getDeliverableStore,
  resetDeliverableStore,
} from '@/domain/marketing';
import { CampaignPlanStore } from '@/domain/marketing/campaign-plan-g1';
import { resetRuntimeState, getRuntimeState } from '@/http';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';
import { resolveTestDatabaseUrl } from '../w1-s1/pg-test-env';
import { loadPgTestEnv } from '../w1-s2/pg-env';

const PRELOAD_PATH = path.resolve(
  process.cwd(),
  'scripts/lib/time-travel-preload.mjs',
);
const TIME_TRAVEL_STATE_SYMBOL = Symbol.for('opcorbit.timeTravelState');
const DAY_MS = 86_400_000;

interface TimeTravelState {
  installed: boolean;
  days: number;
  offsetMs: number;
  realNow: () => number;
  ShiftedDate: DateConstructor;
}

function setupExpiredBoundaryFixture() {
  const releaseStore = resetReleaseStore();
  const vault = resetArtifactVault(releaseStore);
  const deliverables = resetDeliverableStore(releaseStore, vault);
  const runtime = resetRuntimeState();

  const fixtures = loadSyntheticFixtures();
  const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
  const reviewerB = fixtures.actors.find((a) => a.actorId === 'reviewer_b')!;

  const supplementAt = '2026-12-28T05:00:00.000Z';
  const stage1At = '2026-12-28T05:01:00.000Z';
  const issuedAt = '2026-12-28T05:02:00.000Z';
  releaseStore.supplementOpportunityEvidence({
    actor: approverA,
    opportunityId: 'opp_alpha_001',
    sourceTitle: '合成角色证明 A2',
    excerpt: '业务负责人角色已证实。',
    verifiesBuyerRole: true,
    now: supplementAt,
  });

  const fields = {
    serviceName: '合成电商运营核对服务',
    requiredInputs: ['脱敏台账摘要'],
    deliverableScope: '内部品牌单页草稿（仅内部审阅）',
  };

  const issued = releaseStore.issueDigestBoundRelease({
    actor: approverA,
    tenantId: approverA.tenantId,
    projectId: 'proj_synth_pilot_a',
    opportunityId: 'opp_alpha_001',
    fields,
    checklist: {
      serviceNameApproved: true,
      requiredInputsApproved: true,
      deliverableScopeApproved: true,
      expiresAtReviewed: true,
    },
    reviewerActorId: reviewerB.actorId,
    stage1Confirmation: {
      confirmationId: 'conf_http_ttl_1',
      actorId: approverA.actorId,
      stage: 1,
      actionSummary: '核认三字段',
      confirmedAt: stage1At,
    },
    stage2Confirmation: {
      confirmationId: 'conf_http_ttl_2',
      actorId: reviewerB.actorId,
      stage: 2,
      actionSummary: '复核放行',
      confirmedAt: issuedAt,
    },
    now: issuedAt,
  });
  if (!issued.ok) {
    throw new Error(`Failed to issue release: ${issued.message}`);
  }

  const v1 = deliverables.generateBrandOnePager04({
    actor: reviewerB,
    draftId: 'drf_http_ttl_v1',
    tenantId: issued.release.record.tenantId,
    projectId: issued.release.record.projectId,
    opportunityId: issued.release.record.opportunityId,
    releaseId: issued.release.record.releaseId,
    threeFieldValueDigest: issued.release.record.threeFieldValueDigest,
    approvedFields: fields,
    evidenceVersion: issued.release.record.evidenceVersion,
    policyEpoch: issued.release.record.policyEpoch,
    rawOpportunitySourceAttached: false,
    rawEvidenceExcerptsAttached: false,
    stage04ReadOnlyBoundary: true,
    requestedByActorId: reviewerB.actorId,
    requestedAt: '2026-12-28T05:05:00.000Z',
  });
  if (!v1.ok) {
    throw new Error(`Failed to generate v1 draft: ${v1.message}`);
  }

  return {
    releaseStore,
    vault,
    deliverables,
    runtime,
    reviewerB,
    fields,
    release: issued.release.record,
    v1: v1.draft,
  };
}

describe('Clock determinism & +400d time-travel preload guard', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('preload script shifts Date.now(), new Date(), new Date().constructor, and Date() by +400d while preserving native Date semantics, subclasses, and real timers', () => {
    const probe = `
      const { types } = require('node:util');
      const state = globalThis[Symbol.for('opcorbit.timeTravelState')];
      if (!state || !state.installed || state.days !== 400) {
        throw new Error('Time-travel state not installed');
      }
      const realNow = state.realNow();
      const shiftedNow = Date.now();
      const deltaDays = (shiftedNow - realNow) / 86400000;
      if (deltaDays < 399 || deltaDays > 401) {
        throw new Error('Unexpected deltaDays: ' + deltaDays);
      }
      const d = new Date();
      if (!(d instanceof Date)) throw new Error('instanceof Date failed');
      if (d.constructor !== Date) throw new Error('new Date().constructor !== Date');
      const ctorNowDeltaDays = (d.constructor.now() - realNow) / 86400000;
      if (ctorNowDeltaDays < 399 || ctorNowDeltaDays > 401) {
        throw new Error('new Date().constructor.now() not shifted: ' + ctorNowDeltaDays);
      }
      if (Object.prototype.toString.call(d) !== '[object Date]') throw new Error('toString tag failed');
      if (!types.isDate(d)) throw new Error('util.types.isDate failed');
      const cloned = structuredClone(d);
      if (cloned.getTime() !== d.getTime()) throw new Error('structuredClone failed');
      if (Math.abs(d.getTime() - shiftedNow) > 5000) throw new Error('new Date() not shifted');
      class SubDate extends Date {}
      const sub = new SubDate();
      if (!(sub instanceof SubDate) || !(sub instanceof Date)) throw new Error('SubDate instanceof failed');
      if (Math.abs(sub.getTime() - shiftedNow) > 5000) throw new Error('SubDate() not shifted');
      const parsed = new Date('2026-06-15T12:00:00.000Z');
      if (parsed.toISOString() !== '2026-06-15T12:00:00.000Z') throw new Error('new Date(iso) broken');
      if (Date.parse('2026-06-15T12:00:00.000Z') !== parsed.getTime()) throw new Error('Date.parse broken');
      if (Date.UTC(2026, 5, 15, 12, 0, 0) !== parsed.getTime()) throw new Error('Date.UTC broken');
      // Tightened Date() string assertion: must match shifted Date.now() within 5s (not just +-1 year)
      const strDiffMs = Math.abs(Date.parse(Date()) - Date.now());
      if (!Number.isFinite(strDiffMs) || strDiffMs >= 5000) {
        throw new Error('Date() string drift too large: ' + strDiffMs + 'ms');
      }
      setTimeout(() => {
        console.log(JSON.stringify({ ok: true, deltaDays: Math.round(deltaDays), strDiffMs }));
      }, 5);
    `;

    const stdout = execFileSync(
      process.execPath,
      ['--import', PRELOAD_PATH, '-e', probe],
      {
        encoding: 'utf8',
        env: { ...process.env, OPCORBIT_TIME_TRAVEL_DAYS: '400' },
      },
    ).trim();

    const parsed = JSON.parse(stdout) as {
      ok: boolean;
      deltaDays: number;
      strDiffMs: number;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.deltaDays).toBeGreaterThanOrEqual(399);
    expect(parsed.deltaDays).toBeLessThanOrEqual(401);
    expect(parsed.strDiffMs).toBeLessThan(5000);
  });

  it('Worker execArgv preload preserves semicolon-less "use strict", trailing-comment directives, multiline expressions, #! hashbangs, ESM static imports, and workerData while shifting Date by +400d', () => {
    const probe = `
      const { Worker } = require('node:worker_threads');
      const state = globalThis[Symbol.for('opcorbit.timeTravelState')];
      const realNow = state.realNow();

      function runWorker(target, options = {}) {
        const snapshot = JSON.stringify(options);
        return new Promise((resolve, reject) => {
          const w = new Worker(target, options);
          if (JSON.stringify(options) !== snapshot) {
            reject(new Error('Caller Worker options were mutated'));
            return;
          }
          w.once('message', resolve);
          w.once('error', reject);
        });
      }

      (async () => {
        // 1. Semicolon-less CJS "use strict" directive (eval: true, execArgv: [])
        const noSemiStrict = await runWorker(
          '"use strict"\\nconst { parentPort, workerData } = require("node:worker_threads")\\n' +
          'parentPort.postMessage({ isStrict: (function(){ return this === undefined })(), now: Date.now(), ctorMatch: new Date().constructor === Date, wd: workerData })',
          { eval: true, execArgv: [], workerData: { tag: 'no-semi-strict', n: 42 } },
        );
        if (noSemiStrict.isStrict !== true) throw new Error('Semicolon-less CJS strict mode broken');
        if ((noSemiStrict.now - realNow) / 86400000 < 399) throw new Error('Semicolon-less CJS worker not shifted');
        if (noSemiStrict.ctorMatch !== true) throw new Error('Worker Date.constructor mismatch');
        if (noSemiStrict.wd?.tag !== 'no-semi-strict' || noSemiStrict.wd?.n !== 42) throw new Error('workerData corrupted');

        // 2. Trailing-comment directive ("use strict" // comment)
        const commentDirective = await runWorker(
          '"use strict" // trailing comment\\nconst { parentPort } = require("node:worker_threads");\\n' +
          'parentPort.postMessage({ isStrict: (function(){ return this === undefined; })(), now: Date.now() });',
          { eval: true, execArgv: [] },
        );
        if (commentDirective.isStrict !== true) throw new Error('Comment directive strict mode broken');
        if ((commentDirective.now - realNow) / 86400000 < 399) throw new Error('Comment directive worker not shifted');

        // 3. Leading multiline expression ("text"\\n.toUpperCase())
        const multilineExpr = await runWorker(
          'const val = "text"\\n.toUpperCase();\\n"text"\\n.toUpperCase();\\nconst { parentPort } = require("node:worker_threads");\\n' +
          'parentPort.postMessage({ val, now: Date.now() });',
          { eval: true, execArgv: [] },
        );
        if (multilineExpr.val !== 'TEXT') throw new Error('Multiline expression broken: ' + multilineExpr.val);
        if ((multilineExpr.now - realNow) / 86400000 < 399) throw new Error('Multiline expression worker not shifted');

        // 3b. Literal string on line 1 continued by .toUpperCase() on line 2
        const leadingMultiline = await runWorker(
          '"text"\\n.toUpperCase();\\nconst { parentPort } = require("node:worker_threads");\\n' +
          'parentPort.postMessage({ ok: true, now: Date.now() });',
          { eval: true, execArgv: [] },
        );
        if (!leadingMultiline.ok || (leadingMultiline.now - realNow) / 86400000 < 399) {
          throw new Error('Leading multiline string expression worker failed');
        }

        // 4. Hashbang (#!) + semicolon-less strict mode
        const hashbangRes = await runWorker(
          '#!/usr/bin/env node\\n"use strict"\\nconst { parentPort } = require("node:worker_threads");\\n' +
          'parentPort.postMessage({ isStrict: (function(){ return this === undefined; })(), now: Date.now() });',
          { eval: true, execArgv: [] },
        );
        if (hashbangRes.isStrict !== true) throw new Error('Hashbang strict mode broken');
        if ((hashbangRes.now - realNow) / 86400000 < 399) throw new Error('Hashbang worker not shifted');

        // 5a. Real ESM eval Worker with static import
        const esmEvalRes = await runWorker(
          'import { parentPort, workerData } from "node:worker_threads";\\n' +
          'parentPort.postMessage({ now: Date.now(), wd: workerData });',
          { eval: true, execArgv: [], workerData: { tag: 'esm-eval' } },
        );
        if ((esmEvalRes.now - realNow) / 86400000 < 399) throw new Error('ESM eval worker not shifted');
        if (esmEvalRes.wd?.tag !== 'esm-eval') throw new Error('ESM eval workerData corrupted');

        // 5b. Real ESM data: URL Worker with scrubbed env
        const esmDataUrl = new URL(
          'data:text/javascript,' +
            encodeURIComponent(
              'import { parentPort, workerData } from "node:worker_threads"; parentPort.postMessage({ now: Date.now(), wd: workerData });',
            ),
        );
        const esmDataRes = await runWorker(esmDataUrl, {
          env: {},
          workerData: { tag: 'esm-data-url' },
        });
        if ((esmDataRes.now - realNow) / 86400000 < 399) throw new Error('ESM data URL worker not shifted');
        if (esmDataRes.wd?.tag !== 'esm-data-url') throw new Error('ESM data URL workerData corrupted');

        console.log(JSON.stringify({ ok: true }));
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const stdout = execFileSync(
      process.execPath,
      ['--import', PRELOAD_PATH, '-e', probe],
      {
        encoding: 'utf8',
        env: { ...process.env, OPCORBIT_TIME_TRAVEL_DAYS: '400' },
      },
    ).trim();

    expect(JSON.parse(stdout)).toEqual({ ok: true });
  });

  it('omitted execArgv filters process-level flags (e.g. --max-old-space-size) across all 4 Node 24 matrices for both eval Workers and C01 startControlPlane while preserving explicit execArgv validation', () => {
    const preloadUrl = `file://${PRELOAD_PATH}`;
    const evalProbe = `
      const { Worker } = require('node:worker_threads');
      const state = globalThis[Symbol.for('opcorbit.timeTravelState')];
      const realNow = state.realNow();
      const explicitEmpty = process.env.TEST_EXPLICIT_EMPTY_EXEC_ARGV === '1';

      function runEvalWorker(opts) {
        const snapshot = opts ? JSON.stringify(opts) : null;
        return new Promise((resolve, reject) => {
          const w = new Worker(
            'const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ now: Date.now(), execArgv: process.execArgv });',
            opts,
          );
          if (opts && JSON.stringify(opts) !== snapshot) {
            reject(new Error('Caller Worker options mutated'));
            return;
          }
          w.once('message', resolve);
          w.once('error', reject);
        });
      }

      (async () => {
        const opts = explicitEmpty ? { eval: true, execArgv: [] } : { eval: true };
        const res = await runEvalWorker(opts);
        const deltaDays = (res.now - realNow) / 86400000;
        if (deltaDays < 399 || deltaDays > 401) {
          throw new Error('Worker deltaDays out of range: ' + deltaDays);
        }
        const preloadCount = res.execArgv.filter((arg) => arg.includes('time-travel-preload.mjs')).length;
        if (preloadCount !== 1) {
          throw new Error('Expected preload injected once in execArgv, got ' + preloadCount + ': ' + JSON.stringify(res.execArgv));
        }

        // Control: explicit invalid execArgv from caller MUST still fail with ERR_WORKER_INVALID_EXEC_ARGV
        let invalidCode = null;
        try {
          await runEvalWorker({ eval: true, execArgv: ['--max-old-space-size=512'] });
        } catch (err) {
          invalidCode = err && err.code ? err.code : String(err);
        }
        if (invalidCode !== 'ERR_WORKER_INVALID_EXEC_ARGV') {
          throw new Error('Expected ERR_WORKER_INVALID_EXEC_ARGV for explicit invalid execArgv, got: ' + invalidCode);
        }

        console.log(JSON.stringify({ ok: true, deltaDays: Math.round(deltaDays), preloadCount, invalidCode }));
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const c01Probe = `
      const { startControlPlane, readHeartbeatMsSync } = require('./src/control-plane/index.ts');
      const state = globalThis[Symbol.for('opcorbit.timeTravelState')];
      const realNow = state.realNow();
      (async () => {
        const ctrl = await startControlPlane({
          bindHost: '127.0.0.1',
          bindPort: 0,
          heartbeatIntervalMs: 40,
        });
        try {
          const hbMs = readHeartbeatMsSync(ctrl.view);
          const deltaDays = (hbMs - realNow) / 86400000;
          if (deltaDays < 399 || deltaDays > 401) {
            throw new Error('C01 heartbeat not shifted by +400d: ' + deltaDays);
          }
          console.log(JSON.stringify({ ok: true, deltaDays: Math.round(deltaDays), port: ctrl.port }));
        } finally {
          await ctrl.stop();
        }
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const baseEnv: NodeJS.ProcessEnv = { ...process.env, OPCORBIT_TIME_TRAVEL_DAYS: '400' };
    delete baseEnv.NODE_OPTIONS;

    const evalMatrix: Array<{
      name: string;
      cliArgs: string[];
      env: NodeJS.ProcessEnv;
    }> = [
      {
        name: 'default-omit-execArgv',
        cliArgs: ['--import', PRELOAD_PATH, '-e', evalProbe],
        env: { ...baseEnv },
      },
      {
        name: 'cli-max-old-space-omit-execArgv',
        cliArgs: [
          '--max-old-space-size=512',
          '--max-semi-space-size=32',
          '--max-http-header-size',
          '16384',
          '--no-warnings',
          '--import',
          PRELOAD_PATH,
          '-e',
          evalProbe,
        ],
        env: { ...baseEnv },
      },
      {
        name: 'cli-max-old-space-explicit-empty-execArgv',
        cliArgs: ['--max-old-space-size=512', '--import', PRELOAD_PATH, '-e', evalProbe],
        env: { ...baseEnv, TEST_EXPLICIT_EMPTY_EXEC_ARGV: '1' },
      },
      {
        name: 'node-options-max-old-space-omit-execArgv',
        cliArgs: ['-e', evalProbe],
        env: {
          ...baseEnv,
          NODE_OPTIONS: `--max-old-space-size=4096 --import ${preloadUrl}`,
        },
      },
    ];

    for (const row of evalMatrix) {
      const out = execFileSync(process.execPath, row.cliArgs, {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: row.env,
      }).trim();
      const parsed = JSON.parse(out) as {
        ok: boolean;
        deltaDays: number;
        preloadCount: number;
        invalidCode: string;
      };
      expect(parsed.ok, row.name).toBe(true);
      expect(parsed.deltaDays, row.name).toBeGreaterThanOrEqual(399);
      expect(parsed.deltaDays, row.name).toBeLessThanOrEqual(401);
      expect(parsed.preloadCount, row.name).toBe(1);
      expect(parsed.invalidCode, row.name).toBe('ERR_WORKER_INVALID_EXEC_ARGV');
    }

    // Real C01 startControlPlane (which omits execArgv internally) under default, CLI --max-old-space-size=512, and NODE_OPTIONS
    const c01Matrix: Array<{
      name: string;
      cliArgs: string[];
      env: NodeJS.ProcessEnv;
    }> = [
      {
        name: 'c01-default-omit-execArgv',
        cliArgs: ['--import', 'tsx', '--import', PRELOAD_PATH, '-e', c01Probe],
        env: { ...baseEnv },
      },
      {
        name: 'c01-cli-max-old-space-omit-execArgv',
        cliArgs: ['--max-old-space-size=512', '--import', 'tsx', '--import', PRELOAD_PATH, '-e', c01Probe],
        env: { ...baseEnv },
      },
      {
        name: 'c01-node-options-max-old-space-omit-execArgv',
        cliArgs: ['--import', 'tsx', '-e', c01Probe],
        env: {
          ...baseEnv,
          NODE_OPTIONS: `--max-old-space-size=4096 --import ${preloadUrl}`,
        },
      },
    ];

    for (const row of c01Matrix) {
      const out = execFileSync(process.execPath, row.cliArgs, {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: row.env,
      }).trim();
      const parsed = JSON.parse(out) as { ok: boolean; deltaDays: number; port: number };
      expect(parsed.ok, row.name).toBe(true);
      expect(parsed.deltaDays, row.name).toBeGreaterThanOrEqual(399);
      expect(parsed.deltaDays, row.name).toBeLessThanOrEqual(401);
      expect(parsed.port, row.name).toBeGreaterThan(0);
    }
  }, 30_000);

  it('Vitest vi.useFakeTimers() + vi.setSystemTime() overrides clock and vi.useRealTimers() restores the active clock (including +400d ShiftedDate and Date.constructor)', async () => {
    const state = (globalThis as Record<symbol, TimeTravelState | undefined>)[
      TIME_TRAVEL_STATE_SYMBOL
    ];
    const expectShifted =
      Boolean(process.env.OPCORBIT_TIME_TRAVEL_DAYS) &&
      Number(process.env.OPCORBIT_TIME_TRAVEL_DAYS) >= 399;

    if (expectShifted) {
      expect(state?.installed).toBe(true);
      expect(Date.now() - state!.realNow()).toBeGreaterThanOrEqual(399 * DAY_MS);
      expect(new Date().getTime() - state!.realNow()).toBeGreaterThanOrEqual(
        399 * DAY_MS,
      );
      expect(new Date() instanceof Date).toBe(true);
      expect(new Date().constructor).toBe(Date);
      expect(
        (new Date().constructor as DateConstructor).now() - state!.realNow(),
      ).toBeGreaterThanOrEqual(399 * DAY_MS);
      expect(Math.abs(Date.parse(Date()) - Date.now())).toBeLessThan(5000);
      expect(Object.prototype.toString.call(new Date())).toBe('[object Date]');
      expect(utilTypes.isDate(new Date())).toBe(true);
      expect(structuredClone(new Date())).toBeInstanceOf(Date);
    }

    // Event loop timers are NOT frozen under time-travel
    const timerResolved = await new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(true), 5);
    });
    expect(timerResolved).toBe(true);

    // Explicit vi.useFakeTimers + vi.setSystemTime MUST honor test's chosen timestamp
    const pinnedIso = '2026-06-15T12:00:00.000Z';
    vi.useFakeTimers();
    vi.setSystemTime(new Date(pinnedIso));
    expect(new Date().toISOString()).toBe(pinnedIso);
    expect(Date.now()).toBe(Date.parse(pinnedIso));

    // Restoring real timers MUST return to +400d ShiftedDate when active (never silent wall-clock fallback)
    vi.useRealTimers();
    if (expectShifted) {
      expect(Date.now() - state!.realNow()).toBeGreaterThanOrEqual(399 * DAY_MS);
      expect(new Date().getTime() - state!.realNow()).toBeGreaterThanOrEqual(
        399 * DAY_MS,
      );
      expect(new Date().constructor).toBe(Date);
    } else {
      expect(Date.now()).toBeGreaterThan(Date.parse('2026-01-01T00:00:00.000Z'));
    }
  });

  it('HTTP POST /api/v1/deliverables/:id/redraft ignores client-supplied now at both 72h-1ms (201 server clock) and exact 72h expiry (409 fail-closed, 0 new drafts)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const spoofedClientNow = '2026-12-28T05:13:00.000Z';

      // Case 1: Positive control at expiresAt - 1ms (2026-12-31T05:01:59.999Z)
      const preExpiryServerNow = '2026-12-31T05:01:59.999Z';
      vi.setSystemTime(new Date(preExpiryServerNow));
      const f1 = setupExpiredBoundaryFixture();
      const preReq = new Request(
        `http://127.0.0.1:3000/api/v1/deliverables/${f1.v1.record.draftId}/redraft`,
        {
          method: 'POST',
          headers: createSignedAuthHeaders(
            f1.reviewerB.actorId,
            {
              'idempotency-key': 'idem_pre_expiry_server_clock_001',
              'if-match': '"v1"',
            },
            f1.runtime,
          ),
          body: JSON.stringify({
            revisionIntent: 'clarify_scope_boundary',
            revisionNote: 'valid right before 72h TTL boundary',
            now: spoofedClientNow,
          }),
        },
      );
      const preRes = await redraftRoutePost(preReq, {
        params: Promise.resolve({ id: f1.v1.record.draftId }),
      });
      expect(preRes.status).toBe(201);
      const preBody = (await preRes.json()) as {
        ok: boolean;
        data: { deliverable: { record: { createdAt: string; version: number } } };
      };
      expect(preBody.ok).toBe(true);
      expect(preBody.data.deliverable.record.version).toBe(2);
      // MUST stamp authoritative server clock, NEVER client-supplied `now`
      expect(preBody.data.deliverable.record.createdAt).toBe(preExpiryServerNow);

      // Case 2: Negative control at exact 72h TTL expiry (2026-12-31T05:02:00.000Z)
      const exactExpiryServerNow = '2026-12-31T05:02:00.000Z';
      vi.setSystemTime(new Date(exactExpiryServerNow));
      const f2 = setupExpiredBoundaryFixture();
      const draftCountBefore = f2.deliverables.drafts.size;
      const expReq = new Request(
        `http://127.0.0.1:3000/api/v1/deliverables/${f2.v1.record.draftId}/redraft`,
        {
          method: 'POST',
          headers: createSignedAuthHeaders(
            f2.reviewerB.actorId,
            {
              'idempotency-key': 'idem_exact_expiry_spoof_now_002',
              'if-match': '"v1"',
            },
            f2.runtime,
          ),
          body: JSON.stringify({
            revisionIntent: 'clarify_scope_boundary',
            revisionNote: 'attempting to spoof now over HTTP at exact TTL expiry',
            now: spoofedClientNow,
          }),
        },
      );
      const expRes = await redraftRoutePost(expReq, {
        params: Promise.resolve({ id: f2.v1.record.draftId }),
      });
      expect(expRes.status).toBe(409);
      const expBody = (await expRes.json()) as {
        ok: boolean;
        message?: string;
        error?: { message?: string };
      };
      expect(expBody.ok).toBe(false);
      expect(expBody.message ?? expBody.error?.message).toContain('expired');
      expect(f2.deliverables.drafts.size).toBe(draftCountBefore);
    } finally {
      vi.useRealTimers();
    }

    // Re-initialize singletons cleanly
    getReleaseStore();
    getArtifactVault();
    getDeliverableStore();
    getRuntimeState();
  });

  it('invalid now strings fail closed WITHOUT mutating an active release to expired, and subsequent valid now succeeds on the same instance', () => {
    const { releaseStore, deliverables, reviewerB, fields, release, v1 } =
      setupExpiredBoundaryFixture();

    const invalidTimestamps = [
      '',
      'invalid-date',
      'NaN',
      '2026-02-30T00:00:00.000Z',
      '2026-12-28T06:00:00',
      '2026-12-28 06:00:00',
    ];

    for (const badNow of invalidTimestamps) {
      const verifyBad = releaseStore.verifyReleaseForStage04({
        tenantId: release.tenantId,
        projectId: release.projectId,
        opportunityId: release.opportunityId,
        releaseId: release.releaseId,
        threeFieldValueDigest: release.threeFieldValueDigest,
        approvedFields: fields,
        policyEpoch: release.policyEpoch,
        evidenceVersion: release.evidenceVersion,
        now: badNow,
      });
      expect(verifyBad.valid).toBe(false);
      if (!verifyBad.valid) {
        expect(verifyBad.code).toBe('INVALID_TIMESTAMP');
      }
      // Shared release MUST remain active (never mutated to expired by malformed input)
      expect(releaseStore.releases.get(release.releaseId)?.record.status).toBe(
        'active',
      );

      const redraftBad = deliverables.redraftDeliverableVersion({
        actor: reviewerB,
        previousDraftId: v1.record.draftId,
        ifMatchVersion: 1,
        revisionIntent: 'clarify_scope_boundary',
        now: badNow,
      });
      expect(redraftBad.ok).toBe(false);
      if (!redraftBad.ok) {
        expect(redraftBad.status).toBe(422);
        expect(redraftBad.code).toBe('INVALID_RENDER_INPUT');
      }
      expect(releaseStore.releases.get(release.releaseId)?.record.status).toBe(
        'active',
      );
    }

    // Immediately afterward, a valid within-TTL timestamp MUST still succeed on the exact same instance
    const redraftOk = deliverables.redraftDeliverableVersion({
      actor: reviewerB,
      previousDraftId: v1.record.draftId,
      ifMatchVersion: 1,
      revisionIntent: 'clarify_scope_boundary',
      revisionNote: 'valid clock after invalid attempts',
      now: '2026-12-28T05:20:00.000Z',
    });
    expect(redraftOk.ok).toBe(true);
    if (redraftOk.ok) {
      expect(redraftOk.draft.record.version).toBe(2);
    }
  });

  it('RuntimeState.getActiveSession enforces strict UTC ISO validation and rejects calendar rollovers like 2026-02-30', () => {
    const runtime = resetRuntimeState();
    const issuedAt = '2026-02-28T00:00:00.000Z';
    const session = runtime.createSession({
      actorId: 'reviewer_b',
      now: issuedAt,
    });
    expect(session).not.toBeNull();

    // Valid 1 hour after issuance
    expect(
      runtime.getActiveSession(session!.sessionId, '2026-02-28T01:00:00.000Z'),
    ).not.toBeNull();
    // Expired 25 hours after issuance (session TTL is 24h)
    expect(
      runtime.getActiveSession(session!.sessionId, '2026-03-01T01:00:00.000Z'),
    ).toBeNull();
    // Invalid / non-UTC / calendar-rollover timestamps MUST fail closed -> null
    for (const badNow of [
      '',
      'invalid-date',
      '2026-02-30T00:00:00.000Z',
      '2026-02-28T01:00:00',
      '2026-02-28 01:00:00',
    ]) {
      expect(runtime.getActiveSession(session!.sessionId, badNow)).toBeNull();
    }
  });

  it('OPCORBIT_TIME_TRAVEL_NO_PG=1 blocks pg-dev.env fallback under a synthetic HOME even when pg-dev.env exists', () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-no-pg-home-'));
    const prevHome = process.env.HOME;
    const prevNoPg = process.env.OPCORBIT_TIME_TRAVEL_NO_PG;
    const prevDbTest = process.env.DATABASE_URL_TEST;
    const prevCtrlTest = process.env.CONTROL_DATABASE_URL_TEST;
    try {
      const cfgDir = path.join(fakeHome, '.config', 'opcorbit-harness');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(
        path.join(cfgDir, 'pg-dev.env'),
        [
          'DATABASE_URL_TEST=postgresql://synthetic:synthetic@127.0.0.1:5432/synthetic_test',
          'CONTROL_DATABASE_URL_TEST=postgresql://synthetic:synthetic@127.0.0.1:5432/synthetic_ctrl',
        ].join('\n'),
        'utf8',
      );
      process.env.HOME = fakeHome;
      delete process.env.DATABASE_URL_TEST;
      delete process.env.CONTROL_DATABASE_URL_TEST;

      // Control: without OPCORBIT_TIME_TRAVEL_NO_PG, both helpers resolve synthetic pg-dev.env
      delete process.env.OPCORBIT_TIME_TRAVEL_NO_PG;
      expect(resolveTestDatabaseUrl()).toContain('synthetic_test');
      expect(loadPgTestEnv().DATABASE_URL_TEST).toContain('synthetic_test');

      // Under OPCORBIT_TIME_TRAVEL_NO_PG=1, BOTH helpers MUST ignore pg-dev.env and return no PG
      process.env.OPCORBIT_TIME_TRAVEL_NO_PG = '1';
      expect(resolveTestDatabaseUrl()).toBeNull();
      expect(() => loadPgTestEnv()).toThrow(/OPCORBIT_TIME_TRAVEL_NO_PG=1/);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevNoPg === undefined) delete process.env.OPCORBIT_TIME_TRAVEL_NO_PG;
      else process.env.OPCORBIT_TIME_TRAVEL_NO_PG = prevNoPg;
      if (prevDbTest === undefined) delete process.env.DATABASE_URL_TEST;
      else process.env.DATABASE_URL_TEST = prevDbTest;
      if (prevCtrlTest === undefined) delete process.env.CONTROL_DATABASE_URL_TEST;
      else process.env.CONTROL_DATABASE_URL_TEST = prevCtrlTest;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('ordinary CI=true without IP01_TEST_DATABASE_URL still fails closed on ip01-s06-http-integration.test.ts', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' };
    delete env.IP01_TEST_DATABASE_URL;
    delete env.OPCORBIT_TIME_TRAVEL_NO_PG;

    let failedOutput = '';
    let exitCode = 0;
    try {
      execFileSync(
        'pnpm',
        [
          '--filter',
          '@opcorbit/plane1-cockpit-runtime',
          'exec',
          'vitest',
          'run',
          '--config',
          'vitest.config.ts',
          'tests/ip01-s06-http-integration.test.ts',
        ],
        { cwd: process.cwd(), env, encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      const execErr = err as { status?: number; stdout?: string; stderr?: string };
      exitCode = execErr.status ?? 1;
      failedOutput = `${execErr.stdout ?? ''}\n${execErr.stderr ?? ''}`;
    }
    expect(exitCode).not.toBe(0);
    expect(failedOutput).toContain('IP01_TEST_DATABASE_URL is required in CI');
  });

  it('CampaignPlanStore linkOnePager and returnCampaignPlanForRevision reject all 6 invalid timestamps with 422 and ZERO state mutation, then succeed on valid UTC', () => {
    const { releaseStore, vault, deliverables, reviewerB, fields, release, v1 } =
      setupExpiredBoundaryFixture();
    const fixtures = loadSyntheticFixtures();
    const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
    const campaignStore = new CampaignPlanStore(
      releaseStore,
      deliverables,
      vault,
    );

    const created = campaignStore.createCampaignPlan({
      actor: reviewerB,
      tenantId: release.tenantId,
      projectId: release.projectId,
      opportunityId: release.opportunityId,
      releaseId: release.releaseId,
      threeFieldValueDigest: release.threeFieldValueDigest,
      approvedFields: fields,
      evidenceVersion: release.evidenceVersion,
      policyEpoch: release.policyEpoch,
      title: '时钟确定性验证营销方案',
      recommendations: {
        objectives: ['仅限内部演示'],
        messagingAngles: ['严格沿用已放行三字段'],
        internalPreviewChannels: ['内部周会'],
        milestones: ['内部复核'],
        riskAndBoundaryNotes: ['禁止外发'],
      },
      requestedAt: '2026-12-28T05:10:00.000Z',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const planId = created.plan.record.planId;

    const invalidTimestamps = [
      '',
      'invalid-date',
      'NaN',
      '2026-02-30T00:00:00.000Z',
      '2026-12-28T06:00:00',
      '2026-12-28 06:00:00',
    ];

    // 1. linkOnePager with all 6 invalid timestamps -> 422 + 0 state mutation
    const beforeLink = structuredClone(campaignStore.plans.get(planId)!);
    for (const badTs of invalidTimestamps) {
      const badLink = campaignStore.linkOnePager({
        actor: reviewerB,
        planId,
        onePagerDraftId: v1.record.draftId,
        ifMatchVersion: 1,
        linkedAt: badTs,
      });
      expect(badLink.ok).toBe(false);
      if (!badLink.ok) {
        expect(badLink.status).toBe(422);
        expect(badLink.code).toBe('INVALID_CAMPAIGN_INPUT');
      }
      expect(campaignStore.plans.get(planId)).toEqual(beforeLink);
    }

    // Valid UTC linkedAt succeeds immediately afterward
    const goodLink = campaignStore.linkOnePager({
      actor: reviewerB,
      planId,
      onePagerDraftId: v1.record.draftId,
      ifMatchVersion: 1,
      linkedAt: '2026-12-28T05:12:00.000Z',
    });
    expect(goodLink.ok).toBe(true);
    if (!goodLink.ok) return;
    expect(goodLink.plan.linkedOnePagers).toHaveLength(1);

    // Approve plan so approvalDecision is populated before testing returnCampaignPlanForRevision
    const approved = campaignStore.approveCampaignPlanInternal({
      actor: reviewerB,
      planId,
      ifMatchVersion: 1,
      expectedRenderedSha256: goodLink.plan.renderedSha256,
      stage1Confirmation: {
        confirmationId: 'conf_camp_r2_1',
        actorId: approverA.actorId,
        stage: 1,
        actionSummary: '核认方案',
        confirmedAt: '2026-12-28T05:13:00.000Z',
      },
      stage2Confirmation: {
        confirmationId: 'conf_camp_r2_2',
        actorId: reviewerB.actorId,
        stage: 2,
        actionSummary: '独立核准方案',
        confirmedAt: '2026-12-28T05:14:00.000Z',
      },
      approvedAt: '2026-12-28T05:14:00.000Z',
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.plan.approvalDecision).not.toBeNull();

    // 2. returnCampaignPlanForRevision with all 6 invalid timestamps -> 422 + 0 state mutation
    const beforeReturn = structuredClone(campaignStore.plans.get(planId)!);
    for (const badTs of invalidTimestamps) {
      const badReturn = campaignStore.returnCampaignPlanForRevision({
        actor: reviewerB,
        planId,
        ifMatchVersion: 1,
        reason: '测试非法退回时间',
        requiredChanges: ['保持原状'],
        returnedAt: badTs,
      });
      expect(badReturn.ok).toBe(false);
      if (!badReturn.ok) {
        expect(badReturn.status).toBe(422);
        expect(badReturn.code).toBe('INVALID_CAMPAIGN_INPUT');
      }
      expect(campaignStore.plans.get(planId)).toEqual(beforeReturn);
    }

    // Valid UTC returnedAt succeeds immediately afterward with returnHistory.length === 1
    const goodReturn = campaignStore.returnCampaignPlanForRevision({
      actor: reviewerB,
      planId,
      ifMatchVersion: 1,
      reason: '合法时间退回修订',
      requiredChanges: ['更新内部复核说明'],
      returnedAt: '2026-12-28T05:15:00.000Z',
    });
    expect(goodReturn.ok).toBe(true);
    if (goodReturn.ok) {
      expect(goodReturn.plan.returnHistory).toHaveLength(1);
      expect(goodReturn.plan.approvalDecision).toBeNull();
    }
  });

  it('parseStrictUtcIsoTimestampMs, POST /api/v1/deliverables, and CampaignPlanStore accept >=10-digit fractional UTC seconds (matching contracts/identity.ts) while rejecting 2026-02-30 and missing Z', async () => {
    const ts9 = '2026-12-28T05:20:00.123456789Z';
    const ts10 = '2026-12-28T05:20:00.1234567890Z';

    expect(parseStrictUtcIsoTimestampMs(ts9)).toBe(Date.parse(ts9));
    expect(parseStrictUtcIsoTimestampMs(ts10)).toBe(Date.parse(ts10));
    expect(parseStrictUtcIsoTimestampMs('2026-02-30T00:00:00.000Z')).toBeNull();
    expect(parseStrictUtcIsoTimestampMs('2026-12-28T05:20:00.1234567890')).toBeNull();

    const { releaseStore, vault, deliverables, runtime, reviewerB, fields, release } =
      setupExpiredBoundaryFixture();
    const campaignStore = new CampaignPlanStore(
      releaseStore,
      deliverables,
      vault,
    );

    for (const [idx, ts] of [ts9, ts10].entries()) {
      const req = new Request('http://127.0.0.1:3000/api/v1/deliverables', {
        method: 'POST',
        headers: createSignedAuthHeaders(
          reviewerB.actorId,
          { 'idempotency-key': `idem_frac_sec_${idx}` },
          runtime,
        ),
        body: JSON.stringify({
          draftId: `drf_frac_sec_${idx}`,
          tenantId: release.tenantId,
          projectId: release.projectId,
          opportunityId: release.opportunityId,
          releaseId: release.releaseId,
          threeFieldValueDigest: release.threeFieldValueDigest,
          approvedFields: fields,
          evidenceVersion: release.evidenceVersion,
          policyEpoch: release.policyEpoch,
          rawOpportunitySourceAttached: false,
          rawEvidenceExcerptsAttached: false,
          stage04ReadOnlyBoundary: true,
          requestedByActorId: reviewerB.actorId,
          requestedAt: ts,
        }),
      });
      const res = await deliverablesRoutePost(req);
      expect(res.status).toBe(201);

      const campRes = campaignStore.createCampaignPlan({
        actor: reviewerB,
        tenantId: release.tenantId,
        projectId: release.projectId,
        opportunityId: release.opportunityId,
        releaseId: release.releaseId,
        threeFieldValueDigest: release.threeFieldValueDigest,
        approvedFields: fields,
        evidenceVersion: release.evidenceVersion,
        policyEpoch: release.policyEpoch,
        title: `高精度时间营销方案 ${idx}`,
        recommendations: {
          objectives: ['内部验证'],
          messagingAngles: ['沿用放行三字段'],
          internalPreviewChannels: ['内部周会'],
          milestones: ['复核'],
          riskAndBoundaryNotes: ['禁止外发'],
        },
        requestedAt: ts,
      });
      expect(campRes.ok).toBe(true);
    }
  });
});
