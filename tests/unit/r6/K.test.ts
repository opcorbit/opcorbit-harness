import { describe, expect, it } from 'vitest';
import {
  arbitrateBlindReviewFinding,
  BlindReviewError,
  BlindReviewService,
  createBlindReviewRound,
  evaluateBlindReviewOutcome,
  getBlindReviewViewForSeat,
  isRoundValidSignOffForVersion,
  startFreshRevisionReviewRound,
  submitBlindReviewVerdict,
  type BlindReviewFinding,
  type BlindReviewRound,
  type BlindReviewSeatId,
  type BlindReviewVerdictChoice,
  type FindingSeverity,
} from '@/orchestration/blind-review';

const SEATS = ['RV1', 'RV2', 'RV3'] as const;
const CREATED_AT = '2026-12-29T00:00:00.000Z';
const SUBMITTED_AT = {
  RV1: '2026-12-29T00:01:00.000Z',
  RV2: '2026-12-29T00:02:00.000Z',
  RV3: '2026-12-29T00:03:00.000Z',
};
const DECIDED_AT = '2026-12-29T00:04:00.000Z';
const REVISED_AT = '2026-12-29T00:05:00.000Z';

function createRound(): BlindReviewRound {
  return createBlindReviewRound({
    workItemId: 'synthetic-work',
    tenantId: 'synthetic-tenant',
    projectId: 'synthetic-project',
    artifactId: 'synthetic-artifact',
    artifactVersion: 1,
    artifactSha256: 'a'.repeat(64),
    sanitizedArtifactSummary: 'Synthetic V1',
    authorActorId: 'synthetic-author',
    seats: {
      RV1: { reviewerActorId: 'synthetic-reviewer-1', claimedModel: 'model-a' },
      RV2: { reviewerActorId: 'synthetic-reviewer-2', claimedModel: 'model-b' },
      RV3: { reviewerActorId: 'synthetic-reviewer-3', claimedModel: 'model-c' },
    },
    reReviewScope: ['initial scope'],
    now: CREATED_AT,
  });
}

interface ReviewProfile {
  verdict: BlindReviewVerdictChoice;
  severity: FindingSeverity | null;
}

const CLEAR = { verdict: 'approve', severity: null } satisfies ReviewProfile;
const NOTE = { verdict: 'approve', severity: 'P2' } satisfies ReviewProfile;
const BLOCK = { verdict: 'p0_block', severity: 'P0' } satisfies ReviewProfile;
const PROFILES = [
  CLEAR,
  { verdict: 'request_changes', severity: 'P1' },
  BLOCK,
  { verdict: 'approve', severity: 'P0' },
] as const satisfies readonly ReviewProfile[];

function submit(
  round: BlindReviewRound,
  seatId: BlindReviewSeatId,
  profile: ReviewProfile = CLEAR,
): BlindReviewRound {
  return submitBlindReviewVerdict(round, {
    seatId,
    reviewerActorId: round.seats[seatId].reviewerActorId,
    artifactVersion: round.artifactVersion,
    artifactSha8: round.artifactSha8,
    verdict: profile.verdict,
    rationale: `${seatId} ${profile.verdict} rationale`,
    findings: profile.severity
      ? [{
          severity: profile.severity,
          summary: `${seatId} ${profile.severity} finding`,
          evidenceRef: `synthetic/${seatId}/${profile.severity}`,
        }]
      : [],
    actualModel: `model-${seatId}`,
    usageCostCents: 3,
    now: SUBMITTED_AT[seatId],
  });
}

function getSaved(service: BlindReviewService, round: BlindReviewRound): BlindReviewRound {
  const saved = service.getRound(round.roundId);
  if (!saved) throw new Error('Expected an existing synthetic round');
  return saved;
}

function finding(round: BlindReviewRound, seatId: BlindReviewSeatId): BlindReviewFinding {
  const first = round.seats[seatId].findings[0];
  if (!first) throw new Error(`Missing ${seatId} finding in fixture`);
  return first;
}

function arbitrate(
  round: BlindReviewRound,
  seatId: BlindReviewSeatId,
  disposition: 'adopted' | 'evidence_requested' | 'rejected_with_reason',
): BlindReviewRound {
  return arbitrateBlindReviewFinding(round, {
    findingId: finding(round, seatId).findingId,
    actorId: 'synthetic-arbitrator',
    disposition,
    rationale: `Decision: ${disposition}`,
    now: DECIDED_AT,
  });
}

function revise(round: BlindReviewRound) {
  return startFreshRevisionReviewRound(round, {
    newArtifactVersion: 2,
    newArtifactSha256: 'b'.repeat(64),
    sanitizedArtifactSummary: 'Synthetic V2',
    versionDiffSummary: 'Changed evidence',
    reReviewScope: ['check changed evidence'],
    now: REVISED_AT,
  });
}

function expectConflict(service: BlindReviewService, candidate: BlindReviewRound): void {
  const before = getSaved(service, candidate);
  expect(() => service.saveRound(candidate)).toThrow(expect.objectContaining({
    code: 'ROUND_SAVE_CONFLICT',
    httpStatus: 409,
  }));
  expect(getSaved(service, candidate)).toEqual(before);
}

describe('R6K BlindReviewService snapshot persistence', () => {
  it('control: saves new rounds, progressive seats, reveal, exact retries and fresh revision', () => {
    const service = new BlindReviewService();
    const original = createRound();
    expect(service.saveRound(original)).toEqual(original);
    expect(service.saveRound(structuredClone(original))).toEqual(original);

    let latest = original;
    for (const seatId of SEATS) {
      latest = submit(getSaved(service, latest), seatId);
      expect(service.saveRound(latest)).toEqual(latest);
      expect(service.saveRound(structuredClone(latest))).toEqual(latest);
    }
    expect(isRoundValidSignOffForVersion(latest, 1, 'aaaaaaaa')).toBe(true);

    const { supersededRound, freshRound } = revise(getSaved(service, latest));
    expect(service.saveRound(supersededRound)).toEqual(supersededRound);
    expect(service.saveRound(structuredClone(supersededRound))).toEqual(supersededRound);
    expect(service.saveRound(freshRound)).toEqual(freshRound);
    expect(service.listRoundsForWorkItem(original.tenantId, original.workItemId))
      .toEqual([supersededRound, freshRound]);
    expect(service.getLatestRoundForWorkItem(original.tenantId, original.workItemId))
      .toEqual(freshRound);
    expect(evaluateBlindReviewOutcome(freshRound).submittedSeatCount).toBe(0);
    expect(isRoundValidSignOffForVersion(supersededRound, 1, 'aaaaaaaa')).toBe(false);
  });

  it('keeps RV1’s P0 receipt when the original pending snapshot is resaved', () => {
    const service = new BlindReviewService();
    const original = service.saveRound(createRound());
    const afterRv1 = service.saveRound(submit(original, 'RV1', BLOCK));
    let error: unknown;
    try {
      service.saveRound(original);
    } catch (caught) {
      error = caught;
    }

    const rv1 = getSaved(service, original).seats.RV1;
    expect(rv1.status).toBe('submitted');
    expect(rv1.findings).toEqual(afterRv1.seats.RV1.findings);
    expect(rv1.verdict).toBe('p0_block');
    expect(error).toBeInstanceOf(BlindReviewError);
    expect(error).toMatchObject({ httpStatus: 409 });
    expect(getBlindReviewViewForSeat(getSaved(service, original), 'RV2').peers[0])
      .toMatchObject({ seatId: 'RV1', submitted: true, sealed: true });
  });

  it('rejects concurrent sibling snapshots and accepts the retried next seat from current state', () => {
    const service = new BlindReviewService();
    const original = service.saveRound(createRound());
    const staleRv2 = submit(original, 'RV2');
    const savedRv1 = service.saveRound(submit(original, 'RV1', BLOCK));
    expectConflict(service, staleRv2);
    const savedRv2 = service.saveRound(submit(getSaved(service, savedRv1), 'RV2'));
    const revealed = service.saveRound(submit(getSaved(service, savedRv2), 'RV3'));
    expect(revealed.seats.RV1).toEqual(savedRv1.seats.RV1);
    expect(evaluateBlindReviewOutcome(revealed))
      .toMatchObject({ status: 'blocked_by_p0', approveCount: 2, mergeAllowed: false });
  });

  it('rejects edits to submitted evidence, verdict, timestamp, models, cost and round pins', () => {
    const service = new BlindReviewService();
    const submitted = service.saveRound(submit(createRound(), 'RV1', BLOCK));
    const edits: Array<(candidate: BlindReviewRound) => void> = [
      (candidate) => { candidate.seats.RV1.verdict = 'approve'; },
      (candidate) => { candidate.seats.RV1.rationale = 'rewritten'; },
      (candidate) => { candidate.seats.RV1.submittedAt = DECIDED_AT; },
      (candidate) => { candidate.seats.RV1.actualModel = 'different'; },
      (candidate) => { candidate.seats.RV1.claimedModel = 'different'; },
      (candidate) => { candidate.seats.RV1.usageCostCents = 0; },
      (candidate) => { candidate.seats.RV1.findings = []; },
      (candidate) => { finding(candidate, 'RV1').summary = 'rewritten'; },
      (candidate) => { finding(candidate, 'RV1').severity = 'P2'; },
      (candidate) => { finding(candidate, 'RV1').evidenceRef = 'synthetic/changed'; },
      (candidate) => { finding(candidate, 'RV1').findingId = 'different-finding'; },
      (candidate) => { candidate.seats.RV1.reviewerActorId = 'different-reviewer'; },
      (candidate) => { candidate.seats.RV2.reviewerActorId = 'different-reviewer'; },
      (candidate) => { candidate.seats.RV2.pinnedArtifactVersion = 2; },
      (candidate) => { candidate.artifactSha256 = 'b'.repeat(64); },
      (candidate) => { candidate.tenantId = 'different-tenant'; },
      (candidate) => { candidate.status = 'revealed'; },
      (candidate) => { candidate.revealedAt = DECIDED_AT; },
      (candidate) => { candidate.supersededAt = REVISED_AT; },
      (candidate) => { Object.assign(candidate.seats, { extra: candidate.seats.RV1 }); },
    ];
    for (const edit of edits) {
      const candidate = submit(submitted, 'RV2');
      edit(candidate);
      expectConflict(service, candidate);
    }
  });

  it('saves current arbitration and rejects stale or edited dispositions and receipt content', () => {
    const service = new BlindReviewService();
    const revealed = service.saveRound(submit(submit(submit(createRound(), 'RV1', NOTE), 'RV2', NOTE), 'RV3'));
    const firstDecision = arbitrate(revealed, 'RV1', 'adopted');
    const staleDecision = arbitrate(revealed, 'RV2', 'evidence_requested');
    service.saveRound(firstDecision);
    expect(finding(getSaved(service, revealed), 'RV1')).toMatchObject({
      disposition: 'adopted',
      dispositionByActorId: 'synthetic-arbitrator',
      dispositionRationale: 'Decision: adopted',
      disposedAt: DECIDED_AT,
    });
    expect(service.saveRound(structuredClone(firstDecision))).toEqual(firstDecision);
    expectConflict(service, revealed);
    expectConflict(service, staleDecision);

    const edited = arbitrate(getSaved(service, revealed), 'RV1', 'rejected_with_reason');
    finding(edited, 'RV1').evidenceRef = 'synthetic/forged';
    expectConflict(service, edited);
    const forgedDisposition = getSaved(service, revealed);
    Object.assign(finding(forgedDisposition, 'RV1'), {
      disposition: 'rejected_with_reason',
      dispositionByActorId: 'synthetic-forger',
      dispositionRationale: 'fabricated',
      disposedAt: REVISED_AT,
    });
    expectConflict(service, forgedDisposition);

    // Both legitimate decisions use the same clock value.
    const latest = arbitrate(getSaved(service, revealed), 'RV1', 'evidence_requested');
    expect(service.saveRound(latest)).toEqual(latest);
    expectConflict(service, firstDecision);
    expect(finding(getSaved(service, latest), 'RV1').disposition).toBe('evidence_requested');
  });

  it('rejects old arbitration even after a same-time A to B to A state cycle', () => {
    const service = new BlindReviewService();
    const revealed = service.saveRound(submit(submit(submit(createRound(), 'RV1', NOTE), 'RV2'), 'RV3'));
    const firstA = service.saveRound(arbitrate(revealed, 'RV1', 'adopted'));
    const stale = arbitrate(firstA, 'RV1', 'rejected_with_reason');
    const staleRevision = revise(firstA).supersededRound;
    const oldB = arbitrate(firstA, 'RV1', 'evidence_requested');
    const b = service.saveRound(oldB);
    const secondA = service.saveRound(arbitrate(b, 'RV1', 'adopted'));

    expect(secondA).toEqual(firstA);
    expectConflict(service, stale);
    expectConflict(service, oldB);
    expectConflict(service, staleRevision);
    expect(service.saveRound(structuredClone(firstA))).toEqual(secondA);
    const newB = arbitrate(getSaved(service, secondA), 'RV1', 'evidence_requested');
    expect(service.saveRound(newB)).toEqual(oldB);
  });

  it('preserves chained arbitration on the same revealed round and on a newly revealed draft', () => {
    for (const saveRevealFirst of [true, false]) {
      const service = new BlindReviewService();
      const first = service.saveRound(submit(createRound(), 'RV1', NOTE));
      const revealed = submit(submit(getSaved(service, first), 'RV2', NOTE), 'RV3');
      const adopted = arbitrate(revealed, 'RV1', 'adopted');
      const both = arbitrate(adopted, 'RV2', 'rejected_with_reason');
      if (saveRevealFirst) service.saveRound(revealed);
      expect(service.saveRound(both)).toEqual(both);
      expect(getSaved(service, first).status).toBe('revealed');
      expect(finding(getSaved(service, first), 'RV1').disposition).toBe('adopted');
      expect(finding(getSaved(service, first), 'RV2').disposition).toBe('rejected_with_reason');
      expectConflict(service, adopted);
    }
  });

  it('preserves a valid supersession composed with an unsaved submission or arbitration', () => {
    for (const update of ['submission', 'arbitration'] as const) {
      const service = new BlindReviewService();
      const pending = submit(createRound(), 'RV1', NOTE);
      const revealed = submit(submit(pending, 'RV2'), 'RV3');
      const stored = service.saveRound(update === 'submission' ? pending : revealed);
      const next = update === 'submission'
        ? submit(stored, 'RV2')
        : arbitrate(stored, 'RV1', 'adopted');
      const { supersededRound, freshRound } = revise(next);

      expect(service.saveRound(supersededRound)).toEqual(supersededRound);
      expect(service.saveRound(freshRound)).toEqual(freshRound);
      expect(getSaved(service, stored).seats).toEqual(next.seats);
      expectConflict(service, next);
    }
  });

  it('keeps partial superseded rounds terminal and rejects stale superseding snapshots', () => {
    const service = new BlindReviewService();
    const original = service.saveRound(createRound());
    const current = service.saveRound(submit(original, 'RV1', BLOCK));
    expectConflict(service, revise(original).supersededRound);
    const { supersededRound, freshRound } = revise(current);
    service.saveRound(supersededRound);
    service.saveRound(freshRound);

    expectConflict(service, original);
    expectConflict(service, current);
    const rewritten = structuredClone(supersededRound);
    rewritten.supersededAt = DECIDED_AT;
    expectConflict(service, rewritten);
    expect(service.saveRound(structuredClone(supersededRound))).toEqual(supersededRound);
    expect(getSaved(service, freshRound).previousRoundId).toBe(original.roundId);
    expect(finding(getSaved(service, supersededRound), 'RV1').severity).toBe('P0');
  });

  it('isolates nested mutable inputs and save, get, list and latest outputs', () => {
    const service = new BlindReviewService();
    const incoming = submit(createRound(), 'RV1', BLOCK);
    const clean = structuredClone(incoming);
    const returned = service.saveRound(incoming);
    const read = getSaved(service, incoming);
    const list = service.listRoundsForWorkItem(incoming.tenantId, incoming.workItemId);
    const latest = service.getLatestRoundForWorkItem(incoming.tenantId, incoming.workItemId);
    if (!list[0] || !latest) throw new Error('Expected synthetic round in both queries');

    for (const snapshot of [incoming, returned, read, list[0], latest]) {
      expect(snapshot).toEqual(clean);
      finding(snapshot, 'RV1').summary = 'mutation outside the store';
      snapshot.seats.RV1.findings.push(structuredClone(finding(snapshot, 'RV1')));
      snapshot.reReviewScope.push('mutation outside the store');
    }
    expect(getSaved(service, clean)).toEqual(clean);
  });

  it('checks an independent state oracle on each unique semantic matrix case', () => {
    const orders = [
      ['RV1', 'RV2', 'RV3'], ['RV1', 'RV3', 'RV2'],
      ['RV2', 'RV1', 'RV3'], ['RV2', 'RV3', 'RV1'],
      ['RV3', 'RV1', 'RV2'], ['RV3', 'RV2', 'RV1'],
    ] as const;
    const actions = ['stale-prefix', 'edit-and-advance', 'arbitrate-and-replay', 'revise-and-revive'] as const;
    const seen = new Set<string>();
    let cases = 0;
    for (const order of orders) {
      for (const rv1 of PROFILES) {
        for (const rv2 of PROFILES) {
          for (const rv3 of PROFILES) {
            for (const action of actions) {
              const profiles = { RV1: rv1, RV2: rv2, RV3: rv3 };
              const key = JSON.stringify({ order, profiles, action });
              expect(seen.has(key), key).toBe(false);
              seen.add(key);

              const service = new BlindReviewService();
              const original = service.saveRound(createRound());
              const [first, second, third] = order;
              const firstSaved = service.saveRound(submit(original, first, profiles[first]));
              expectMatrixState(getSaved(service, original), profiles, [first], 'sealed_collecting');

              if (action === 'stale-prefix') {
                expectConflict(service, original);
              } else if (action === 'edit-and-advance') {
                const tampered = submit(firstSaved, second, profiles[second]);
                if (profiles[first].severity === null) {
                  tampered.seats[first].rationale = 'synthetic/replaced-rationale';
                } else {
                  finding(tampered, first).evidenceRef = 'synthetic/replaced-evidence';
                }
                expectConflict(service, tampered);
              }

              const secondSaved = service.saveRound(submit(getSaved(service, original), second, profiles[second]));
              expectMatrixState(getSaved(service, original), profiles, [first, second], 'sealed_collecting');
              const revealed = service.saveRound(submit(secondSaved, third, profiles[third]));
              expectMatrixState(getSaved(service, original), profiles, order, 'revealed');

              if (action === 'arbitrate-and-replay') {
                const target = order.find((seat) => profiles[seat].severity !== null);
                if (target) {
                  const decision = arbitrate(getSaved(service, original), target, 'adopted');
                  service.saveRound(decision);
                  expectConflict(service, revealed);
                } else {
                  expect(() => arbitrateBlindReviewFinding(getSaved(service, original), {
                    findingId: 'synthetic-missing-finding',
                    actorId: 'synthetic-arbitrator',
                    disposition: 'adopted',
                    rationale: 'Decision: adopted',
                    now: DECIDED_AT,
                  })).toThrow(expect.objectContaining({ code: 'FINDING_NOT_FOUND' }));
                  expectConflict(service, secondSaved);
                }
                expectMatrixState(getSaved(service, original), profiles, order, 'revealed', target);
              } else if (action === 'revise-and-revive') {
                const { supersededRound, freshRound } = revise(getSaved(service, original));
                service.saveRound(supersededRound);
                service.saveRound(freshRound);
                expectConflict(service, revealed);
                const savedOld = getSaved(service, original);
                const savedFresh = getSaved(service, freshRound);
                expectMatrixState(savedOld, profiles, order, 'superseded_by_revision');
                expectMatrixState(savedFresh, profiles, [], 'sealed_collecting');
                expect(savedOld.supersededAt).toBe(REVISED_AT);
                expect(savedFresh).toMatchObject({
                  previousRoundId: original.roundId,
                  roundNumber: 2,
                  artifactVersion: 2,
                  artifactSha8: 'bbbbbbbb',
                });
                expect(isRoundValidSignOffForVersion(savedOld, 1, 'aaaaaaaa')).toBe(false);
              } else {
                expect(service.saveRound(structuredClone(revealed))).toEqual(revealed);
              }
              cases += 1;
            }
          }
        }
      }
    }
    expect(cases).toBe(1536);
    expect(seen.size).toBe(cases);
    console.log(`R6K_CASES=${cases}`);
  });
});

function expectMatrixState(
  round: BlindReviewRound,
  profiles: Record<BlindReviewSeatId, ReviewProfile>,
  submitted: readonly BlindReviewSeatId[],
  status: BlindReviewRound['status'],
  adoptedSeat?: BlindReviewSeatId,
): void {
  expect(round.status).toBe(status);
  const last = submitted.at(-1);
  expect(round.revealedAt).toBe(submitted.length === 3 && last ? SUBMITTED_AT[last] : null);
  expect(round.supersededAt).toBe(status === 'superseded_by_revision' ? REVISED_AT : null);

  for (const seatId of SEATS) {
    const profile = profiles[seatId];
    const persisted = round.seats[seatId];
    if (!submitted.includes(seatId)) {
      expect(persisted).toMatchObject({ status: 'pending', verdict: null, submittedAt: null, findings: [] });
      continue;
    }
    expect(persisted).toMatchObject({
      status: 'submitted',
      verdict: profile.verdict,
      submittedAt: SUBMITTED_AT[seatId],
      rationale: `${seatId} ${profile.verdict} rationale`,
      actualModel: `model-${seatId}`,
      usageCostCents: 3,
    });
    if (profile.severity === null) {
      expect(persisted.findings).toEqual([]);
      continue;
    }
    expect(persisted.findings).toHaveLength(1);
    expect(finding(round, seatId)).toMatchObject({
      severity: profile.severity,
      summary: `${seatId} ${profile.severity} finding`,
      evidenceRef: `synthetic/${seatId}/${profile.severity}`,
      disposition: seatId === adoptedSeat ? 'adopted' : 'open',
      disposedAt: seatId === adoptedSeat ? DECIDED_AT : null,
    });
  }

  const approves = submitted.filter((seat) => profiles[seat].verdict === 'approve').length;
  const changes = submitted.filter((seat) => profiles[seat].verdict === 'request_changes').length;
  const blocks = submitted.filter((seat) => profiles[seat].verdict === 'p0_block').length;
  const p0Seats = submitted.filter((seat) => profiles[seat].severity === 'P0');
  const unresolved = submitted.some((seat) =>
    seat !== adoptedSeat && profiles[seat].severity !== null && profiles[seat].severity !== 'P0',
  );
  let outcome = 'incomplete';
  if (submitted.length === 3) {
    if (p0Seats.length > 0) outcome = 'blocked_by_p0';
    else if (changes > 0 || unresolved) outcome = 'disagreement_requires_arbitration';
    else outcome = 'unanimous_plan_approved_no_auto_exec';
  }
  const evaluation = evaluateBlindReviewOutcome(round);
  expect(evaluation).toMatchObject({
    status: outcome,
    submittedSeatCount: submitted.length,
    missingSeatIds: SEATS.filter((seat) => !submitted.includes(seat)),
    approveCount: approves,
    requestChangesCount: changes,
    p0BlockCount: blocks,
    mergeAllowed: outcome === 'unanimous_plan_approved_no_auto_exec',
    autoExecutionAllowed: false,
  });
  expect(evaluation.openP0FindingIds).toHaveLength(p0Seats.length);
  expect(getBlindReviewViewForSeat(round, 'RV1').peerVerdictsHidden)
    .toBe(status === 'sealed_collecting');
}
