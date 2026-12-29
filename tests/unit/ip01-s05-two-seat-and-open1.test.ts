import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GET as getReview, POST as postReview } from '../../app/api/v1/work-items/[id]/review/route';
import { POST as postVerdict } from '../../app/api/v1/work-items/[id]/review/verdicts/route';
import { BlindReviewCompareView, type BlindReviewCompareViewProps } from '../../packages/plane1-cockpit-ui/src/components/BlindReviewCompareView';
import { getRuntimeState, resetRuntimeState } from '@/http';
import { createAppDb } from '@db/pools';
import {
  BLIND_REVIEW_SEATS,
  createBlindReviewRound,
  getBlindReviewViewForSeat,
  resetBlindReviewService,
  startFreshRevisionReviewRound,
  submitBlindReviewVerdict,
} from '@/orchestration/blind-review';
import { createSignedSessionCookieHeader } from '../http/test-auth-helper';

const shaV1 = 'c'.repeat(64);
const shaV2 = 'c'.repeat(8) + 'd'.repeat(56);
const sealedRationale = 'synthetic sealed rationale';
const sealedFinding = 'synthetic sealed finding';
const sealedModel = 'synthetic-sealed-model';
const workItemId = 'wi_alpha_001';
const reviewUrl = `http://localhost/api/v1/work-items/${workItemId}/review`;
const context = { params: Promise.resolve({ id: workItemId }) };

function request(path = '', body?: object, actorId = 'approver_a', version = 1) {
  return new Request(reviewUrl + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      cookie: createSignedSessionCookieHeader(actorId),
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      'if-match': `"v${version}"`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const actors = { RV1: 'approver_a', RV2: 'reviewer_b', RV3: 'single_sme_owner' };
const threeSeatInput = {
  workItemId,
  projectId: 'proj_synth_pilot_a',
  artifactId: 'synthetic-artifact',
  artifactVersion: 1,
  artifactSha256: shaV1,
  sanitizedArtifactSummary: 'Synthetic review summary',
  authorActorId: 'unauthorized_c',
  seats: {
    RV1: { reviewerActorId: actors.RV1, claimedModel: 'test-1' },
    RV2: { reviewerActorId: actors.RV2, claimedModel: 'test-2' },
    RV3: { reviewerActorId: actors.RV3, claimedModel: 'test-3' },
  },
};
const newVersion = {
  newArtifactVersion: 2,
  newArtifactSha256: shaV2,
  sanitizedArtifactSummary: 'Synthetic revision',
  versionDiffSummary: 'Revised synthetic evidence',
  reReviewScope: ['evidence'],
};

function newThreeSeatRound() {
  const tenantId = getRuntimeState().getActor(actors.RV1)!.tenantId;
  return createBlindReviewRound({ ...threeSeatInput, tenantId });
}

function threeSeatPartial() {
  const initial = newThreeSeatRound();
  return submitBlindReviewVerdict(initial, {
    seatId: 'RV1',
    reviewerActorId: actors.RV1,
    artifactVersion: 1,
    artifactSha8: shaV1.slice(0, 8),
    verdict: 'p0_block',
    rationale: sealedRationale,
    findings: [{ severity: 'P0', summary: sealedFinding, evidenceRef: 'evidence:sealed' }],
    actualModel: sealedModel,
  });
}

describe('AC36 · OPEN 1 three-seat regression', () => {
  let service: ReturnType<typeof resetBlindReviewService>;

  beforeEach(() => {
    resetRuntimeState();
    service = resetBlindReviewService();
  });

  it('keeps the submitted peer sealed when V1 is superseded with two pending seats', () => {
    expect(BLIND_REVIEW_SEATS).toEqual(['RV1', 'RV2', 'RV3']);
    const { supersededRound, freshRound } = startFreshRevisionReviewRound(threeSeatPartial(), newVersion);
    const old = getBlindReviewViewForSeat(supersededRound, 'RV2');
    expect.soft(old.peerVerdictsHidden).toBe(true);
    expect.soft(old.evaluation).toBeNull();
    expect.soft(old.peers).toEqual([
      { seatId: 'RV1', focus: 'business_scenario', submitted: true, sealed: true },
      { seatId: 'RV3', focus: 'policy_cost_engineering', submitted: false, sealed: true },
    ]);
    expect(freshRound.revealedAt).toBeNull();
    expect(Object.values(freshRound.seats).map((seat) => seat.status)).toEqual(['pending', 'pending', 'pending']);
  });

  it('redacts aggregate counters and raw receipts in collection and after an incomplete revision', async () => {
    const previous = service.saveRound(threeSeatPartial());
    const assertSealed = async (expectedStatus: string) => {
      const response = await getReview(request(), context);
      expect(response.status).toBe(200);
      const body = await response.json();
      const old = body.data.rounds[0];
      expect.soft(old.status).toBe(expectedStatus);
      expect.soft(old.evaluation).toBeNull();
      expect.soft(old.seats).toEqual({
        RV1: { seatId: 'RV1', status: 'submitted', sealed: true },
        RV2: { seatId: 'RV2', status: 'pending', sealed: true },
        RV3: { seatId: 'RV3', status: 'pending', sealed: true },
      });
      const json = JSON.stringify(old);
      for (const privateValue of [
        sealedRationale, sealedFinding, sealedModel, 'approveCount', 'p0BlockCount',
        'openP0FindingIds', 'distinctActualModels',
      ]) {
        expect.soft(json).not.toContain(privateValue);
      }
      return body.data.rounds;
    };

    await assertSealed('sealed_collecting');
    const revised = await postReview(request('', {
      action: 'start_revision_round',
      previousRoundId: previous.roundId,
      ...newVersion,
    }), context);
    expect(revised.status).toBe(201);
    expect.soft((await revised.json()).data.evaluation).toBeNull();
    const rounds = await assertSealed('superseded_by_revision');
    expect(rounds[1]).toMatchObject({ artifactVersion: 2, status: 'sealed_collecting', evaluation: null });
  });

  it('requires the complete digest and matching version in the verdict HTTP route', async () => {
    const round = service.saveRound(newThreeSeatRound());
    const body = {
      roundId: round.roundId,
      seatId: 'RV1',
      artifactVersion: 1,
      artifactSha8: round.artifactSha8,
      verdict: 'approve',
      rationale: 'Synthetic approval',
    };
    expect.soft((await postVerdict(request('/verdicts', body), context)).status).toBe(422);
    expect.soft((await postVerdict(request('/verdicts', { ...body, artifactSha256: shaV2 }), context)).status).toBe(412);
    expect.soft((await postVerdict(request('/verdicts', { ...body, artifactVersion: 2, artifactSha256: shaV1 }), context)).status).toBe(412);
    expect.soft(service.getRound(round.roundId)?.seats.RV1.status).toBe('pending');
    const valid = { ...body, artifactSha256: shaV1 };
    const { artifactSha8: _displayDigest, ...fullOnly } = valid;
    const accepted = await postVerdict(request('/verdicts', fullOnly), context);
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).data.evaluation).toBeNull();
  });

  it('serves a sealed own-seat view only to its assigned actor', async () => {
    service.saveRound(threeSeatPartial());
    const denied = await getReview(request('?seatId=RV1', undefined, actors.RV2), context);
    expect.soft(denied.status).toBe(404);
    expect.soft(await denied.text()).not.toContain(sealedRationale);
    const own = await getReview(request('?seatId=RV1'), context);
    expect(own.status).toBe(200);
    expect((await own.json()).data.seatView.ownSeat.rationale).toBe(sealedRationale);
  });

  it('keeps genuinely revealed three-seat history visible after a later revision', async () => {
    let round = threeSeatPartial();
    for (const seatId of ['RV2', 'RV3'] as const) {
      round = submitBlindReviewVerdict(round, {
        seatId, reviewerActorId: actors[seatId], artifactVersion: 1, artifactSha8: round.artifactSha8,
        verdict: 'approve', rationale: 'Synthetic approval',
      });
    }
    const { supersededRound } = startFreshRevisionReviewRound(round, newVersion);
    service.saveRound(supersededRound);
    expect(getBlindReviewViewForSeat(supersededRound, 'RV2')).toMatchObject({
      peerVerdictsHidden: false,
      evaluation: { p0BlockCount: 1 },
    });
    const response = await getReview(request(), context);
    expect((await response.json()).data.rounds[0]).toMatchObject({
      evaluation: { p0BlockCount: 1 },
      seats: { RV1: { rationale: sealedRationale } },
    });
  });
});

const manager = { tenantId: 'ip01-tenant', projectId: 'ip01-project', actorId: 'report-author', canManageInternalReports: true as const };
const reviewer1 = { tenantId: manager.tenantId, projectId: manager.projectId, actorId: 'reviewer-1' };
const reviewer2 = { ...reviewer1, actorId: 'reviewer-2' };
const reportInput = {
  reportId: 'internal-report',
  originalRef: 'vault:immutable:original-1',
  sha256: shaV1,
  t4DecisionId: 'synthetic-decision-1',
  authorActorId: manager.actorId,
  reviewers: { RV1: reviewer1.actorId, RV2: reviewer2.actorId },
};
const revisionInput = {
  ...reportInput,
  originalRef: 'vault:immutable:original-2',
  sha256: shaV2,
  t4DecisionId: 'synthetic-decision-2',
};
const opinion = {
  verdict: 'request_changes' as const,
  rationale: sealedRationale,
  actualModel: sealedModel,
  usageTokens: null,
  usageCostCents: null,
  findings: [{ findingId: 'f1', severity: 'P1' as const, summary: sealedFinding, evidenceRef: null }],
};
const approve = { verdict: 'approve' as const, rationale: 'Synthetic approval', findings: [], usageTokens: 0, usageCostCents: 0 };
const disposition = { seatId: 'RV1' as const, findingId: 'f1', action: 'adopted' as const, reason: 'Synthetic disposition' };
const connectionString = process.env.IP01_TEST_DATABASE_URL;

describe.skipIf(!connectionString)('AC09–14 · independent two-seat review on PostgreSQL', () => {
  const schemaName = 'ip01_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString });
  const pool = new Pool({ connectionString, options: `-c search_path=${schemaName}` });
  const db = createAppDb(pool);
  let Engine: typeof import('@/orchestration/ip01-two-seat-review').Ip01TwoSeatReview;
  let engine: InstanceType<typeof Engine>;
  let schema: typeof import('@db/schema/ip01-internal-reports');

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA "${schemaName}"`);
    schema = await import('@db/schema/ip01-internal-reports');
    ({ Ip01TwoSeatReview: Engine } = await import('@/orchestration/ip01-two-seat-review'));
    const migration = await generateMigration(
      generateDrizzleJson({}),
      generateDrizzleJson({
        ip01InternalReportVersions: schema.ip01InternalReportVersions,
        ip01ReviewReceipts: schema.ip01ReviewReceipts,
        ip01ReviewFindingHistory: schema.ip01ReviewFindingHistory,
      }),
    );
    for (const statement of migration) {
      await pool.query(statement.replaceAll('"public".', `"${schemaName}".`));
    }
    for (const statement of schema.ip01InternalReportIntegrityDdl) await pool.query(statement);
  });

  afterAll(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await admin.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE ip01_internal_report_versions CASCADE');
    engine = new Engine(db);
  });

  it('rejects short digests, same-prefix different digests, another original, and wrong T4 decisions', async () => {
    const binding = await engine.create(manager, reportInput);
    for (const patch of [
      { sha256: shaV1.slice(0, 8) },
      { sha256: shaV2 },
      { originalRef: revisionInput.originalRef },
      { t4DecisionId: revisionInput.t4DecisionId },
    ]) {
      await expect(engine.submit(reviewer1, { ...binding, ...patch }, 'RV1', opinion)).rejects.toMatchObject({
        code: 'REPORT_BINDING_MISMATCH',
      });
    }
    expect(await engine.getReview(manager, binding)).toMatchObject({ activeSeat: 'RV1', submittedCount: 0, receipts: null });
  });

  it('rejects authors and duplicate seats, cross-project access and unauthorized seat operations', async () => {
    await expect(engine.create(manager, {
      ...reportInput, reviewers: { ...reportInput.reviewers, RV2: manager.actorId },
    })).rejects.toMatchObject({ code: 'AUTHOR_CANNOT_REVIEW' });
    await expect(engine.create(manager, {
      ...reportInput, reviewers: { RV1: reviewer1.actorId, RV2: reviewer1.actorId },
    })).rejects.toMatchObject({ code: 'DISTINCT_REVIEWERS_REQUIRED' });
    const binding = await engine.create(manager, reportInput);
    await expect(engine.submit(manager, binding, 'RV1', opinion)).rejects.toMatchObject({ code: 'SEAT_FORBIDDEN' });
    await expect(engine.getSeatView(reviewer2, binding, 'RV1')).rejects.toMatchObject({ code: 'SEAT_FORBIDDEN' });
    await expect(engine.submit({ ...reviewer1, projectId: 'other-project' }, binding, 'RV1', opinion))
      .rejects.toMatchObject({ code: 'REPORT_NOT_FOUND' });
    await expect(engine.getReview({ ...manager, canManageInternalReports: false } as unknown as typeof manager, binding))
      .rejects.toMatchObject({ code: 'MANAGEMENT_FORBIDDEN' });
    await expect(engine.submit(reviewer2, binding, 'RV2', approve)).rejects.toMatchObject({ code: 'SEAT_NOT_ACTIVE' });
  });

  it('persists a single seat across service instances and rejects adoption with a missing seat', async () => {
    const binding = await engine.create(manager, reportInput);
    const first = await engine.submit(reviewer1, binding, 'RV1', opinion);
    expect(first).toMatchObject({ seatId: 'RV1', sealed: true });
    const reloaded = new Engine(db);
    const staff = await reloaded.getReview(manager, binding);
    const peer = await reloaded.getSeatView(reviewer2, binding, 'RV2');
    expect(staff).toMatchObject({ activeSeat: 'RV2', submittedCount: 1, receipts: null, findingHistory: null });
    expect(peer).toMatchObject({ ownReceipt: null, receipts: null, revealedAt: null });
    expect(JSON.stringify({ staff, peer })).not.toMatch(/synthetic sealed|synthetic-sealed-model/);
    expect((await reloaded.getSeatView(reviewer1, binding, 'RV1')).ownReceipt?.rationale).toBe(sealedRationale);
    await expect(reloaded.recordDisposition(manager, binding, disposition)).rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' });
  });

  it('retires incomplete V1 without disclosure and starts V2 with zero effective opinions', async () => {
    const binding = await engine.create(manager, reportInput);
    await engine.submit(reviewer1, binding, 'RV1', opinion);
    const next = await engine.revise(manager, binding, revisionInput);
    expect(next).toMatchObject({ version: 2, originalRef: revisionInput.originalRef, sha256: shaV2 });
    expect(await engine.getReview(manager, binding)).toMatchObject({
      status: 'superseded', activeSeat: null, submittedCount: 1, receipts: null, revealedAt: null,
    });
    expect((await engine.getSeatView(reviewer2, binding, 'RV2')).receipts).toBeNull();
    expect(await engine.getReview(manager, next)).toMatchObject({ activeSeat: 'RV1', submittedCount: 0, effectiveOpinionCount: 0 });
    await expect(engine.submit(reviewer2, binding, 'RV2', approve)).rejects.toMatchObject({ code: 'REPORT_SUPERSEDED' });
    await expect(engine.submit(reviewer1, { ...next, sha256: binding.sha256 }, 'RV1', opinion))
      .rejects.toMatchObject({ code: 'REPORT_BINDING_MISMATCH' });
    await expect(engine.recordDisposition(manager, binding, disposition)).rejects.toMatchObject({ code: 'REPORT_SUPERSEDED' });
    const submitted = await pool.query('SELECT version, rationale FROM ip01_review_receipts');
    expect(submitted.rows).toEqual([{ version: 1, rationale: sealedRationale }]);
  });

  it('reveals two independent receipts, reports missing evidence and keeps item history', async () => {
    const binding = await engine.create(manager, reportInput);
    await engine.submit(reviewer1, binding, 'RV1', opinion);
    await engine.submit(reviewer2, binding, 'RV2', approve);
    const view = await engine.getReview(manager, binding);
    expect(view).toMatchObject({
      status: 'revealed', activeSeat: null, effectiveOpinionCount: 2,
      receipts: [{ actualModel: sealedModel, usageTokens: null }, { actualModel: null, usageTokens: 0 }],
      verdictsDiffer: true,
      missingEvidence: [{ seatId: 'RV1', findingId: 'f1' }],
    });
    expect((await engine.getSeatView(reviewer2, binding, 'RV2')).receipts).toHaveLength(2);
    await expect(engine.recordDisposition(manager, binding, disposition)).rejects.toMatchObject({ code: 'FINDING_EVIDENCE_REQUIRED' });
    await engine.recordDisposition(manager, binding, { ...disposition, action: 'evidence_requested' });
    await engine.recordDisposition(manager, binding, { ...disposition, action: 'rejected' });
    await expect(engine.recordDisposition(manager, binding, { ...disposition, findingId: 'missing' }))
      .rejects.toMatchObject({ code: 'FINDING_NOT_FOUND' });
    expect((await engine.getReview(manager, binding)).findingHistory?.map((event) => event.action))
      .toEqual(['evidence_requested', 'rejected']);
  });

  it('enforces immutable originals, sealed receipts and append-only decisions in PG', async () => {
    const binding = await engine.create(manager, reportInput);
    await engine.submit(reviewer1, binding, 'RV1', opinion);
    await expect(pool.query('UPDATE ip01_internal_report_versions SET original_ref = $1', ['changed']))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query('UPDATE ip01_internal_report_versions SET revealed_at = now()'))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query('DELETE FROM ip01_review_receipts')).rejects.toMatchObject({ code: '23514' });
    await engine.submit(reviewer2, binding, 'RV2', approve);
    await engine.recordDisposition(manager, binding, { ...disposition, action: 'rejected' });
    await expect(pool.query('UPDATE ip01_review_finding_history SET reason = $1', ['changed']))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('serializes the last seat against revision and never carries an opinion to V2', async () => {
    const binding = await engine.create(manager, reportInput);
    await engine.submit(reviewer1, binding, 'RV1', opinion);
    const [lastSeat, revision] = await Promise.allSettled([
      engine.submit(reviewer2, binding, 'RV2', approve),
      new Engine(db).revise(manager, binding, revisionInput),
    ]);
    expect(revision.status).toBe('fulfilled');
    if (revision.status !== 'fulfilled') throw revision.reason;

    const old = await engine.getReview(manager, binding);
    if (lastSeat.status === 'fulfilled') {
      expect(old.receipts).toHaveLength(2);
      expect(old.revealedAt).not.toBeNull();
    } else {
      expect(lastSeat.reason).toMatchObject({ code: 'REPORT_SUPERSEDED' });
      expect(old).toMatchObject({ submittedCount: 1, receipts: null, revealedAt: null });
    }
    expect(old.effectiveOpinionCount).toBe(0);
    expect(await engine.getReview(manager, revision.value)).toMatchObject({
      activeSeat: 'RV1', submittedCount: 0, effectiveOpinionCount: 0,
    });
  });

  it('keeps only one receipt per seat under concurrent submission and adopts an evidenced finding', async () => {
    const binding = await engine.create(manager, reportInput);
    const evidenced = { ...opinion, findings: [{ ...opinion.findings[0]!, evidenceRef: 'evidence:synthetic' }] };
    const attempts = await Promise.allSettled([
      engine.submit(reviewer1, binding, 'RV1', evidenced),
      new Engine(db).submit(reviewer1, binding, 'RV1', evidenced),
    ]);
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find((attempt) => attempt.status === 'rejected')).toMatchObject({
      reason: { code: 'SEAT_ALREADY_SUBMITTED' },
    });
    await engine.submit(reviewer2, binding, 'RV2', approve);
    await engine.recordDisposition(manager, binding, disposition);
    const next = await engine.revise(manager, binding, revisionInput);
    expect((await engine.getReview(manager, binding)).findingHistory).toEqual([
      expect.objectContaining({ action: 'adopted', t4DecisionId: reportInput.t4DecisionId }),
    ]);
    expect((await engine.getReview(manager, next)).findingHistory).toBeNull();
  });
});

describe('AC20 · two-seat comparison', () => {
  const seat = {
    seatId: 'RV1', label: '席位一', engineLabel: '合成模型', verdict: 'pass' as const, summary: sealedRationale,
    findings: [{ severity: 'P1' as const, text: sealedFinding, evidenceRef: null }],
    sha8: shaV1.slice(0, 8), sha256: shaV1, usageTokens: null, usageCostCents: null,
  };
  const comparison = {
    mode: 'ip01_two_seat' as const,
    peerVerdictsHidden: false,
    reviewId: 'report-compare', title: '内部报告 V1', dossierSha8: seat.sha8, dossierSha256: shaV1,
    createdAt: '2026-12-29', divergencePoints: ['结论分歧'],
    seats: [seat, { ...seat, seatId: 'RV2', label: '席位二', sha256: shaV2, verdict: 'block' as const, usageTokens: 0, usageCostCents: 0 }],
  };

  function render(review: BlindReviewCompareViewProps['review']) {
    return renderToStaticMarkup(createElement(BlindReviewCompareView, { review }));
  }

  it('compares full digests, marks missing evidence, and distinguishes unknown from measured zero', () => {
    const html = render(comparison);
    expect.soft(html).toContain('data-sha-match="false"');
    expect.soft(html).toContain('结论分歧');
    expect.soft(html).toContain('缺证');
    expect.soft(html).toContain('用量未知');
    expect.soft(html).toContain('0 tokens');
  });

  it('flags an absent full digest even when both short digests match', () => {
    const html = render({ ...comparison, dossierSha256: undefined });
    expect(html).toContain('data-sha-match="false"');
    expect(html).toContain('缺失或无效');
    expect(html).not.toContain('全席一致');
  });

  it('hides review content until both preview seats are ready', () => {
    const html = render({ ...comparison, seats: [seat], peerVerdictsHidden: true });
    expect.soft(html).toContain('封存');
    expect.soft(html).not.toContain(sealedRationale);
    expect.soft(html).not.toContain(sealedFinding);
    expect.soft(html).not.toContain('结论分歧');
  });
});
