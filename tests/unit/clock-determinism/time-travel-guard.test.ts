import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { types as utilTypes } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { POST as redraftRoutePost } from '../../../app/api/v1/deliverables/[id]/redraft/route';
import { getReleaseStore, resetReleaseStore } from '@/domain/releases';
import { getArtifactVault, resetArtifactVault } from '@/artifacts';
import { getDeliverableStore, resetDeliverableStore } from '@/domain/marketing';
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

  it('eval Worker wrapper preserves CJS "use strict" directive prologue, #! hashbang, ESM eval, and workerData while shifting Date by +400d', () => {
    const probe = `
      const { Worker } = require('node:worker_threads');
      const state = globalThis[Symbol.for('opcorbit.timeTravelState')];
      const realNow = state.realNow();

      function runEvalWorker(code, options = {}) {
        return new Promise((resolve, reject) => {
          const w = new Worker(code, { eval: true, ...options });
          w.once('message', resolve);
          w.once('error', reject);
        });
      }

      (async () => {
        // 1. CJS "use strict" directive prologue MUST stay strict
        const strictRes = await runEvalWorker(
          '"use strict";\\nconst { parentPort, workerData } = require("node:worker_threads");\\n' +
          'parentPort.postMessage({ isStrict: (function(){ return this === undefined; })(), now: Date.now(), ctorMatch: new Date().constructor === Date, wd: workerData });',
          { execArgv: [], workerData: { tag: 'strict-cjs', n: 42 } },
        );
        if (strictRes.isStrict !== true) throw new Error('CJS strict mode broken');
        if ((strictRes.now - realNow) / 86400000 < 399) throw new Error('CJS strict worker not shifted');
        if (strictRes.ctorMatch !== true) throw new Error('CJS worker Date.constructor mismatch');
        if (strictRes.wd?.tag !== 'strict-cjs' || strictRes.wd?.n !== 42) throw new Error('workerData corrupted');

        // 2. Hashbang (#!) on line 1 MUST execute without SyntaxError
        const hashbangRes = await runEvalWorker(
          '#!/usr/bin/env node\\n"use strict";\\nconst { parentPort } = require("node:worker_threads");\\n' +
          'parentPort.postMessage({ isStrict: (function(){ return this === undefined; })(), now: Date.now() });',
          { execArgv: [] },
        );
        if (hashbangRes.isStrict !== true) throw new Error('Hashbang strict mode broken');
        if ((hashbangRes.now - realNow) / 86400000 < 399) throw new Error('Hashbang worker not shifted');

        // 3. ESM eval Worker MUST execute and observe +400d shift + workerData
        const esmRes = await runEvalWorker(
          'import { parentPort, workerData } from "node:worker_threads";\\n' +
          'parentPort.postMessage({ now: Date.now(), wd: workerData });',
          { workerData: { tag: 'esm-eval' } },
        );
        if ((esmRes.now - realNow) / 86400000 < 399) throw new Error('ESM worker not shifted');
        if (esmRes.wd?.tag !== 'esm-eval') throw new Error('ESM workerData corrupted');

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
});
