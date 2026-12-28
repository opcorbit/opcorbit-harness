import { describe, expect, it } from 'vitest';
import {
  BlindReviewError,
  arbitrateBlindReviewFinding,
  createBlindReviewRound,
  evaluateBlindReviewOutcome,
  getBlindReviewViewForSeat,
  isRoundValidSignOffForVersion,
  startFreshRevisionReviewRound,
  submitBlindReviewVerdict,
} from '@/orchestration';

const SHA_V1 = 'a'.repeat(64);
const SHA_V2 = 'b'.repeat(64);

function spawnDefaultRound() {
  return createBlindReviewRound({
    workItemId: 'wi_alpha_001',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    artifactId: 'art_plan_001',
    artifactVersion: 1,
    artifactSha256: SHA_V1,
    sanitizedArtifactSummary: '脱敏方案草案 V1（不含作者身份与上游会话）',
    authorActorId: 'author_x',
    authorBotId: 'bot_author_01',
    seats: {
      RV1: {
        reviewerActorId: 'rv_actor_1',
        reviewerBotId: 'bot_rv1',
        claimedModel: 'model-alpha',
      },
      RV2: {
        reviewerActorId: 'rv_actor_2',
        reviewerBotId: 'bot_rv2',
        claimedModel: 'model-beta',
      },
      RV3: {
        reviewerActorId: 'rv_actor_3',
        reviewerBotId: 'bot_rv3',
        claimedModel: 'model-gamma',
      },
    },
  });
}

describe('Wave 2 Slot 4 — Three-Seat Isolated Blind Review (US-079, US-092, US-101)', () => {
  it('enforces non-author isolation and distinct seat reviewers pinned to identical sha8/version', () => {
    expect(() =>
      createBlindReviewRound({
        workItemId: 'wi_alpha_001',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        artifactId: 'art_plan_001',
        artifactVersion: 1,
        artifactSha256: SHA_V1,
        sanitizedArtifactSummary: '草案',
        authorActorId: 'approver_a',
        seats: {
          RV1: { reviewerActorId: 'approver_a', claimedModel: 'm1' },
          RV2: { reviewerActorId: 'rv2', claimedModel: 'm2' },
          RV3: { reviewerActorId: 'rv3', claimedModel: 'm3' },
        },
      }),
    ).toThrow(/Non-author isolation violated/);

    const round = spawnDefaultRound();
    expect(round.artifactSha8).toBe(SHA_V1.slice(0, 8));
    expect(round.seats.RV1.pinnedArtifactSha8).toBe(round.artifactSha8);
    expect(round.seats.RV2.pinnedArtifactSha8).toBe(round.artifactSha8);
    expect(round.seats.RV3.pinnedArtifactSha8).toBe(round.artifactSha8);
    expect(round.seats.RV1.authorIdentityStripped).toBe(true);
    expect(round.seats.RV1.upstreamChatHistoryExcluded).toBe(true);
  });

  it('hides peer verdicts until ALL 3 seats submit, NEVER merges by 2:1 majority when 1 seat raises P0, and requires fresh round for V2', () => {
    let round = spawnDefaultRound();

    // Seat RV1 approves V1
    round = submitBlindReviewVerdict(round, {
      seatId: 'RV1',
      reviewerActorId: 'rv_actor_1',
      artifactVersion: 1,
      artifactSha8: round.artifactSha8,
      actualModel: 'model-alpha-v1',
      verdict: 'approve',
      rationale: '业务场景闭环完整，同意方案。',
      usageCostCents: 120,
    });

    // While RV2 & RV3 have not submitted, RV2 view MUST hide RV1's verdict & rationale!
    const rv2ViewSealed = getBlindReviewViewForSeat(round, 'RV2');
    expect(rv2ViewSealed.peerVerdictsHidden).toBe(true);
    expect(rv2ViewSealed.evaluation).toBeNull();
    const rv1PeerFromRv2 = rv2ViewSealed.peers.find((p) => p.seatId === 'RV1')!;
    expect(rv1PeerFromRv2.sealed).toBe(true);
    expect(rv1PeerFromRv2.submitted).toBe(true);
    expect('verdict' in rv1PeerFromRv2).toBe(false);

    // Seat RV2 approves V1
    round = submitBlindReviewVerdict(round, {
      seatId: 'RV2',
      reviewerActorId: 'rv_actor_2',
      artifactVersion: 1,
      artifactSha8: round.artifactSha8,
      actualModel: 'model-beta-v1',
      verdict: 'approve',
      rationale: '运行与恢复链路符合预期，赞成。',
      usageCostCents: 140,
    });

    // Still missing RV3 -> incomplete, merge forbidden!
    const evalIncomplete = evaluateBlindReviewOutcome(round);
    expect(evalIncomplete.status).toBe('incomplete');
    expect(evalIncomplete.allSeatsSubmitted).toBe(false);
    expect(evalIncomplete.missingSeatIds).toEqual(['RV3']);
    expect(evalIncomplete.mergeAllowed).toBe(false);
    expect(evalIncomplete.majorityVoteBlocked).toBe(true);

    // Mismatched sha8 MUST be rejected (412)
    expect(() =>
      submitBlindReviewVerdict(round, {
        seatId: 'RV3',
        reviewerActorId: 'rv_actor_3',
        artifactVersion: 1,
        artifactSha8: 'ffffffff',
        verdict: 'approve',
        rationale: '错版指纹',
      }),
    ).toThrow(BlindReviewError);

    // Seat RV3 raises P0 risk ("撤权后仍可能导出") -> reveals all 3 seats
    round = submitBlindReviewVerdict(round, {
      seatId: 'RV3',
      reviewerActorId: 'rv_actor_3',
      artifactVersion: 1,
      artifactSha8: round.artifactSha8,
      actualModel: 'model-gamma-v1',
      verdict: 'p0_block',
      rationale: '发现撤权后缓存仍可能触发导出风险，必须阻断合并。',
      findings: [
        {
          severity: 'P0',
          summary: '撤权后仍可能通过旧下载链接导出交付物',
          evidenceRef: 'trace:revoke-export-gap-01',
        },
      ],
      usageCostCents: 160,
    });

    expect(round.status).toBe('revealed');
    expect(round.revealedAt).not.toBeNull();

    // Now peer verdicts are visible to all seats
    const rv1ViewRevealed = getBlindReviewViewForSeat(round, 'RV1');
    expect(rv1ViewRevealed.peerVerdictsHidden).toBe(false);
    const rv3FromRv1 = rv1ViewRevealed.peers.find((p) => p.seatId === 'RV3')!;
    expect(rv3FromRv1.sealed).toBe(false);

    // CRITICAL INVARIANT: 2 approve + 1 P0 MUST block (NEVER merge by majority vote!)
    const evalP0 = evaluateBlindReviewOutcome(round);
    expect(evalP0.status).toBe('blocked_by_p0');
    expect(evalP0.approveCount).toBe(2);
    expect(evalP0.p0BlockCount).toBe(1);
    expect(evalP0.mergeAllowed).toBe(false);
    expect(evalP0.majorityVoteForbidden).toBe(true);
    expect(evalP0.majorityVoteBlocked).toBe(true);
    expect(evalP0.autoExecutionAllowed).toBe(false);

    // Human arbitration adopts the P0 finding & requests remediation in V2
    const p0FindingId = round.seats.RV3.findings[0]!.findingId;
    round = arbitrateBlindReviewFinding(round, {
      findingId: p0FindingId,
      actorId: 'approver_a',
      disposition: 'adopted',
      rationale: '采纳 P0 阻断意见，在 V2 补齐撤权即时拦截与缓存清零。',
    });
    expect(round.seats.RV3.findings[0]!.disposition).toBe('adopted');

    // Launch fresh V2 review round — V1 is superseded and NEVER counts as V2 sign-off
    const { supersededRound, freshRound } = startFreshRevisionReviewRound(round, {
      newArtifactVersion: 2,
      newArtifactSha256: SHA_V2,
      sanitizedArtifactSummary: '修订版 V2：已补齐撤权即时阻断导出与清屏',
      versionDiffSummary: 'V1 -> V2：新增撤权后导出硬拦截与 epoch 校验',
      reReviewScope: ['撤权导出链路', '旧设备缓存清零'],
    });
    expect(supersededRound.status).toBe('superseded_by_revision');
    expect(isRoundValidSignOffForVersion(supersededRound, 2, SHA_V2.slice(0, 8))).toBe(false);
    expect(freshRound.roundNumber).toBe(2);
    expect(freshRound.status).toBe('sealed_collecting');
    expect(freshRound.artifactSha8).toBe(SHA_V2.slice(0, 8));

    // All 3 seats independently approve V2 (even if using same model, flagged honestly!)
    let v2 = freshRound;
    for (const [seatId, actorId] of [
      ['RV1', 'rv_actor_1'],
      ['RV2', 'rv_actor_2'],
      ['RV3', 'rv_actor_3'],
    ] as const) {
      v2 = submitBlindReviewVerdict(v2, {
        seatId,
        reviewerActorId: actorId,
        artifactVersion: 2,
        artifactSha8: v2.artifactSha8,
        actualModel: 'n1x-qwen3-72b',
        verdict: 'approve',
        rationale: 'V2 已彻底消除撤权导出风险，同意通过方案。',
      });
    }

    const evalV2 = evaluateBlindReviewOutcome(v2);
    expect(evalV2.status).toBe('unanimous_plan_approved_no_auto_exec');
    expect(evalV2.mergeAllowed).toBe(true);
    expect(evalV2.autoExecutionAllowed).toBe(false);
    // Honesty check: same model running 3 times is NEVER masqueraded as 3 distinct models
    expect(evalV2.sameModelIndependentRuns).toBe(true);
    expect(evalV2.distinctActualModels).toEqual(['n1x-qwen3-72b']);
    expect(isRoundValidSignOffForVersion(v2, 2, SHA_V2.slice(0, 8))).toBe(true);
  });
});
