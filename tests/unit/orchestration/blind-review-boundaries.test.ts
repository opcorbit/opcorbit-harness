import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { createAppDb } from '@db/pools';
import {
  createBlindReviewRound,
  evaluateBlindReviewOutcome,
  getBlindReviewViewForSeat,
  submitBlindReviewVerdict,
  type BlindReviewSeatId,
  type SubmitBlindVerdictInput,
} from '@/orchestration/blind-review';
import { Ip01TwoSeatReview } from '@/orchestration/ip01-two-seat-review';

const now = '2026-12-28T09:00:00Z';
const seats = {
  RV1: { reviewerActorId: 'actor_first', reviewerBotId: 'bot_first', claimedModel: 'model_alpha' },
  RV2: { reviewerActorId: 'actor_second', reviewerBotId: 'bot_second', claimedModel: 'model_beta' },
  RV3: { reviewerActorId: 'actor_third', reviewerBotId: 'bot_third', claimedModel: 'model_gamma' },
};
const input = {
  workItemId: 'work_synthetic', tenantId: 'tenant_synthetic', projectId: 'project_synthetic',
  artifactId: 'artifact_synthetic', artifactVersion: 1, artifactSha256: 'a'.repeat(64),
  sanitizedArtifactSummary: 'Sanitized report', authorActorId: 'actor_author', seats, now,
};

function verdict(seatId: BlindReviewSeatId, actualModel: string): SubmitBlindVerdictInput {
  return {
    seatId, actualModel, reviewerActorId: seats[seatId].reviewerActorId, artifactVersion: 1,
    artifactSha8: 'aaaaaaaa', verdict: 'approve', rationale: 'Review evidence', now,
  };
}

describe('blind review boundaries', () => {
  it('requires distinct bot identities even across different reviewer accounts', () => {
    expect(() => createBlindReviewRound({
      ...input,
      seats: { ...seats, RV2: { ...seats.RV2, reviewerBotId: seats.RV1.reviewerBotId } },
    })).toThrow(expect.objectContaining({ code: 'DUPLICATE_REVIEW_SEAT_BOT' }));
  });

  it('detects a same-family pair in a mixed panel while sealing peer details until reveal', () => {
    let round = submitBlindReviewVerdict(createBlindReviewRound(input), verdict('RV1', 'openai/gpt-5.2-2025-12-11'));
    const view = getBlindReviewViewForSeat(round, 'RV2');
    expect(view.peers[0]).toEqual({ seatId: 'RV1', focus: 'business_scenario', submitted: true, sealed: true });
    expect(view.evaluation).toBeNull();
    round = submitBlindReviewVerdict(round, verdict('RV2', 'GPT-5.2'));
    round = submitBlindReviewVerdict(round, verdict('RV3', 'gemini-3-pro'));
    expect(evaluateBlindReviewOutcome(round)).toMatchObject({
      sameModelIndependentRuns: true, mergeAllowed: true, autoExecutionAllowed: false,
    });
  });

  it('blocks an open P0 even when all verdict labels say approve', () => {
    let round = submitBlindReviewVerdict(createBlindReviewRound(input), verdict('RV1', 'model_alpha'));
    round = submitBlindReviewVerdict(round, verdict('RV2', 'model_beta'));
    round = submitBlindReviewVerdict(round, {
      ...verdict('RV3', 'model_gamma'), findings: [{ severity: 'P0', summary: 'Missing invariant', evidenceRef: 'evidence:synthetic' }],
    });
    expect(evaluateBlindReviewOutcome(round)).toMatchObject({
      status: 'blocked_by_p0', mergeAllowed: false, majorityVoteBlocked: true,
    });
  });

  it('rejects two-seat assignments that collapse to one reviewer after normalization', async () => {
    const pool = new Pool();
    const review = new Ip01TwoSeatReview(createAppDb(pool));
    try {
      await expect(review.create({
        actorId: 'actor_manager', tenantId: input.tenantId, projectId: input.projectId, canManageInternalReports: true,
      }, {
        reportId: 'report_synthetic', authorActorId: input.authorActorId,
        originalRef: 'report:synthetic', sha256: input.artifactSha256, t4DecisionId: 'decision_synthetic',
        reviewers: { RV1: 'actor_first', RV2: ' actor_first ' },
      })).rejects.toMatchObject({ code: 'DISTINCT_REVIEWERS_REQUIRED' });
    } finally {
      await pool.end();
    }
  });
});
