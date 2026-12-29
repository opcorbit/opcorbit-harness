import { describe, expect, it } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { EngineeringEvidenceP5Service } from '@/artifacts/engineering-evidence-p5';
import {
  buildReverificationPayload,
  clearSubmittedDraft,
  mergeEngineeringBoard,
  reverificationKey,
} from '@features/deliverables/reverification';

function setup() {
  const service = new EngineeringEvidenceP5Service();
  const actor = loadSyntheticFixtures().actors.find(({ actorId }) => actorId === 'reviewer_b')!;
  const reviewId = 'eer_alpha_seed_001';
  const returned = service.returnChangeWithIssues({
    actor,
    reviewId,
    pinnedCommitSha: 'deb5d5e',
    clientSurface: 'mobile_web',
    issues: [
      { filePath: 'src/example.ts', lineRange: 'L1-L2', severity: 'major', description: '甲' },
      { filePath: 'src/example.ts', lineRange: 'L3-L4', severity: 'major', description: '乙' },
    ],
  });
  if (!returned.ok) throw new Error('无法建立两条待复验问题');
  const board = returned.data;
  const [first, second] = board.issues.slice(-2);
  if (!first || !second) throw new Error('缺少待复验问题');
  return { service, actor, reviewId, board, first, second };
}

describe('US-132 逐条复验状态', () => {
  it('单条未通过请求由真实服务保存证据，其他问题保持原样', () => {
    const { service, actor, reviewId, board, first, second } = setup();
    const draft = { sourceVersion: board.recordVersion, commitSha: 'abc1234', evidence: '复测仍失败' };
    const payload = buildReverificationPayload(board, first.issueId, draft, false);
    expect(payload).toEqual({
      action: 'reverify_issues',
      revisedCommitSha: 'abc1234',
      verifications: [{ issueId: first.issueId, verifiedPass: false, verificationEvidence: '复测仍失败' }],
    });
    if (!payload) throw new Error('没有生成未通过请求');
    const result = service.reverifyIssues({ actor, reviewId, ...payload });
    if (!result.ok) throw new Error(result.code);
    expect(result.data.board.recordVersion).toBe(board.recordVersion + 1);
    expect(result.data.newlyClosedIssueIds).toEqual([]);
    expect(result.data.remainingOpenIssueIds).toEqual(expect.arrayContaining([first.issueId, second.issueId]));
    expect(result.data.board.issues.find(({ issueId }) => issueId === first.issueId)).toMatchObject({
      status: 'open',
      reverifiedCommitSha: 'abc1234',
      reverificationEvidence: '复测仍失败',
    });
    expect(result.data.board.issues.find(({ issueId }) => issueId === second.issueId)).toEqual(second);
  });

  it('真实服务升版后，旧草稿和已关闭问题均不能生成请求', () => {
    const { service, actor, reviewId, board, first, second } = setup();
    const draft = { sourceVersion: board.recordVersion, commitSha: 'abc1234', evidence: '甲已通过' };
    const payload = buildReverificationPayload(board, first.issueId, draft, true);
    if (!payload) throw new Error('没有生成通过请求');
    const updated = service.reverifyIssues({ actor, reviewId, ...payload });
    if (!updated.ok) throw new Error(updated.code);
    const current = updated.data.board;
    const previousDraft = { ...draft, evidence: '乙未通过' };
    const confirmedDraft = { ...previousDraft, sourceVersion: current.recordVersion };
    expect(buildReverificationPayload(current, second.issueId, previousDraft, false)).toBeNull();
    expect(buildReverificationPayload(current, first.issueId, confirmedDraft, false)).toBeNull();
    expect(buildReverificationPayload(current, second.issueId, confirmedDraft, false)?.verifications)
      .toEqual([{ issueId: second.issueId, verifiedPass: false, verificationEvidence: '乙未通过' }]);
  });

  it('同名看板的乱序回执只合并目标看板且版本不回退', () => {
    const { board } = setup();
    const other = { ...board, review: { ...board.review, reviewId: 'other' } };
    const current = [other, board];
    const newer = { ...board, recordVersion: board.recordVersion + 2 };
    const merged = mergeEngineeringBoard(current, newer);
    expect(merged).toEqual([other, newer]);
    expect(mergeEngineeringBoard(merged, { ...board, recordVersion: board.recordVersion + 1 })).toBe(merged);
    expect(mergeEngineeringBoard([other], newer)).toEqual([other]);
  });

  it('只清除原提交草稿，保留同名看板、同板其他行及提交后的新编辑', () => {
    const first = reverificationKey('review-one', 'issue-a');
    const second = reverificationKey('review-one', 'issue-b');
    const otherBoard = reverificationKey('review-two', 'issue-a');
    const draft = { sourceVersion: 1, commitSha: 'abc1234', evidence: '原证据' };
    const original = { [first]: draft, [second]: draft, [otherBoard]: draft };
    expect(clearSubmittedDraft(original, first, draft)).toEqual({ [second]: draft, [otherBoard]: draft });
    const edited = { ...original, [first]: { ...draft } };
    expect(clearSubmittedDraft(edited, first, draft)).toBe(edited);
    const confirmed = { ...original, [first]: { ...draft, sourceVersion: 2 } };
    expect(clearSubmittedDraft(confirmed, first, draft)).toBe(confirmed);
  });
});
