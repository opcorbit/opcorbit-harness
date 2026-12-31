import { execFileSync } from 'node:child_process';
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

describe('Clock determinism & +400d time-travel preload guard', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('preload script shifts Date.now(), new Date(), and Date() by +400d while preserving native Date semantics and real timers', () => {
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
      if (Object.prototype.toString.call(d) !== '[object Date]') throw new Error('toString tag failed');
      if (!types.isDate(d)) throw new Error('util.types.isDate failed');
      const cloned = structuredClone(d);
      if (cloned.getTime() !== d.getTime()) throw new Error('structuredClone failed');
      if (Math.abs(d.getTime() - shiftedNow) > 5000) throw new Error('new Date() not shifted');
      const parsed = new Date('2026-06-15T12:00:00.000Z');
      if (parsed.toISOString() !== '2026-06-15T12:00:00.000Z') throw new Error('new Date(iso) broken');
      if (Date.parse('2026-06-15T12:00:00.000Z') !== parsed.getTime()) throw new Error('Date.parse broken');
      if (Date.UTC(2026, 5, 15, 12, 0, 0) !== parsed.getTime()) throw new Error('Date.UTC broken');
      const strYear = new Date(Date()).getUTCFullYear();
      const expectedYear = d.getUTCFullYear();
      if (Math.abs(strYear - expectedYear) > 1) throw new Error('Date() string not shifted');
      setTimeout(() => {
        console.log(JSON.stringify({ ok: true, deltaDays: Math.round(deltaDays) }));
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

    const parsed = JSON.parse(stdout) as { ok: boolean; deltaDays: number };
    expect(parsed.ok).toBe(true);
    expect(parsed.deltaDays).toBeGreaterThanOrEqual(399);
    expect(parsed.deltaDays).toBeLessThanOrEqual(401);
  });

  it('Vitest vi.useFakeTimers() + vi.setSystemTime() overrides clock and vi.useRealTimers() restores the active clock (including +400d ShiftedDate)', async () => {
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
    } else {
      expect(Date.now()).toBeGreaterThan(Date.parse('2026-01-01T00:00:00.000Z'));
    }
  });

  it('HTTP POST /api/v1/deliverables/:id/redraft ignores client-supplied now and fails closed on expired release', async () => {
    const releaseStore = resetReleaseStore();
    const vault = resetArtifactVault(releaseStore);
    const deliverables = resetDeliverableStore(releaseStore, vault);
    const runtime = resetRuntimeState();

    const fixtures = loadSyntheticFixtures();
    const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
    const reviewerB = fixtures.actors.find((a) => a.actorId === 'reviewer_b')!;

    // Issue a release that expired in the past relative to real/shifted server clock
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
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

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
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;

    // Attacker attempts to spoof `now` inside the HTTP body to bypass the expired 72h TTL
    const req = new Request(
      `http://127.0.0.1:3000/api/v1/deliverables/${v1.draft.record.draftId}/redraft`,
      {
        method: 'POST',
        headers: createSignedAuthHeaders(
          reviewerB.actorId,
          {
            'idempotency-key': 'idem_spoof_now_001',
            'if-match': '"v1"',
          },
          runtime,
        ),
        body: JSON.stringify({
          revisionIntent: 'clarify_scope_boundary',
          revisionNote: 'attempting to spoof now over HTTP',
          now: '2026-12-28T05:13:00.000Z',
        }),
      },
    );

    const res = await redraftRoutePost(req, {
      params: Promise.resolve({ id: v1.draft.record.draftId }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      ok: boolean;
      message?: string;
      error?: { message?: string };
    };
    expect(body.ok).toBe(false);
    expect(body.message ?? body.error?.message).toContain('expired');

    // Clean up singletons
    getReleaseStore();
    getArtifactVault();
    getDeliverableStore();
    getRuntimeState();
  });

  it('RuntimeState.getActiveSession supports deterministic optional now injection', () => {
    const runtime = resetRuntimeState();
    const issuedAt = '2026-06-01T00:00:00.000Z';
    const session = runtime.createSession({
      actorId: 'reviewer_b',
      now: issuedAt,
    });
    expect(session).not.toBeNull();

    // Valid 1 hour after issuance
    expect(
      runtime.getActiveSession(session!.sessionId, '2026-06-01T01:00:00.000Z'),
    ).not.toBeNull();
    // Expired 25 hours after issuance (session TTL is 24h)
    expect(
      runtime.getActiveSession(session!.sessionId, '2026-06-02T01:00:00.000Z'),
    ).toBeNull();
  });
});
