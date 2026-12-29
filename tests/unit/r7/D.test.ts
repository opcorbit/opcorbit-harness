import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  ContinuityD2aG3Engine,
  type CrossToolSameVersionReviewRecord,
  type SubmitCrossToolReviewInput,
} from '@/domain/conversations/continuity-d2a-g3';

const tenantId = 'tenant_synth_review';
const projectId = 'proj_synth_review';
const actorId = 'actor_synth_review';
const createdAt = '2026-01-01T00:00:00.000Z';
const firstAt = '2026-01-01T01:00:00.000Z';
const secondAt = '2026-01-01T02:00:00.000Z';
const revisedAt = '2026-01-01T03:00:00.000Z';
const retriedAt = '2026-01-01T04:00:00.000Z';
const firstExcerpt = 'Review the existing retention policy.';
const nextExcerpt = 'Review the revised retention policy and its exceptions.';
const wrongDigest = '0'.repeat(64);

const finding = {
  findingId: 'fnd_synth_retention',
  severity: 'medium',
  summary: 'The retention period is ambiguous.',
  suggestedChange: 'Give the number of days.',
} as const;

const tools = {
  left: { toolId: 'synthetic-desktop', clientSurface: 'desktop_tauri' },
  right: { toolId: 'synthetic-cli', clientSurface: 'cli' },
} as const;
type Side = keyof typeof tools;

function startReview(reverse = false) {
  const engine = new ContinuityD2aG3Engine();
  const author = tools[reverse ? 'right' : 'left'];
  const reviewer = tools[reverse ? 'left' : 'right'];
  const created = engine.createCrossToolReview({
    tenantId, projectId, actorId,
    direction: reverse ? 'tool_b_to_tool_a' : 'tool_a_to_tool_b',
    authorToolId: author.toolId,
    authorSurface: author.clientSurface,
    authorModelId: 'synthetic-author-model',
    authorEstimatedCostCents: 20,
    reviewerToolId: reviewer.toolId,
    reviewerSurface: reviewer.clientSurface,
    reviewerModelId: 'synthetic-reviewer-model',
    reviewerEstimatedCostCents: 10,
    sourceVersion: 1,
    selectionExcerpt: firstExcerpt,
    now: createdAt,
  });
  const { reviewPairId } = created.review;

  function receipt(side: Side, fields: Partial<SubmitCrossToolReviewInput> = {}): SubmitCrossToolReviewInput {
    return {
      tenantId, reviewPairId, actorId,
      ...tools[side],
      reviewVersion: 1,
      verdict: 'changes_requested',
      findings: [{ ...finding }],
      now: firstAt,
      ...fields,
    };
  }

  function read(): CrossToolSameVersionReviewRecord {
    const current = engine.getReview(tenantId, reviewPairId);
    if (!current) throw new Error('The synthetic review has disappeared');
    return current;
  }

  function revise() {
    return engine.recordRevisionDisposition({
      tenantId, reviewPairId, actorId,
      newVersion: 2,
      newSelectionExcerpt: nextExcerpt,
      resolutions: [{
        findingId: finding.findingId,
        disposition: 'accepted',
        rationale: 'The revised policy lists the exceptions.',
      }],
      now: revisedAt,
    });
  }

  return { engine, created, reviewPairId, receipt, read, revise, author };
}

it('control: accepts both tools once and completes a newer revision', () => {
  const { engine, receipt, read, revise } = startReview();
  const left = receipt('left');
  const right = receipt('right', { verdict: 'approved', findings: [], now: secondAt });

  expect(engine.submitCrossToolReview(left)).toMatchObject({
    version: 3,
    review: { status: 'partially_reviewed', toolBSubmission: null },
  });
  expect(engine.submitCrossToolReview(right)).toMatchObject({
    version: 4,
    review: {
      status: 'dual_reviewed',
      contractReview: { toolA: { verdict: 'changes_requested' }, toolB: { verdict: 'approved' } },
    },
  });

  expect(revise()).toMatchObject({
    version: 5,
    review: {
      sourceVersion: 2, status: 'revised', toolASubmission: null,
      toolBSubmission: null, contractReview: null,
      revisionHistory: [{ fromVersion: 1, toVersion: 2, resolutions: [{ findingId: finding.findingId }] }],
    },
  });
  expect(() => engine.submitCrossToolReview(left))
    .toThrow(expect.objectContaining({ code: 'VERSION_MISMATCH_412', httpStatus: 412 }));
  expect(() => engine.submitCrossToolReview(receipt('left', {
    reviewVersion: 2, reviewedDigestSha256: createHash('sha256').update(firstExcerpt).digest('hex'),
  }))).toThrow(expect.objectContaining({ code: 'VERSION_MISMATCH_412', httpStatus: 412 }));

  expect(engine.submitCrossToolReview({ ...right, reviewVersion: 2 })).toMatchObject({
    version: 6, review: { status: 'partially_reviewed', toolASubmission: null },
  });
  expect(engine.submitCrossToolReview({ ...left, reviewVersion: 2, verdict: 'approved' })).toMatchObject({
    version: 7, review: { status: 'dual_reviewed', sourceVersion: 2 },
  });
  expect(read().contractReview?.targetVersionDigest)
    .toBe(createHash('sha256').update(nextExcerpt).digest('hex'));
  expect(engine.getTenantVersion(tenantId)).toBe(7);
});

it.each(['partially_reviewed', 'dual_reviewed'] as const)(
  'regression: protects the accepted side in %s',
  (phase) => {
    const { engine, receipt, read } = startReview();
    const initial = receipt('left');
    engine.submitCrossToolReview(initial);
    if (phase === 'dual_reviewed') engine.submitCrossToolReview(receipt('right'));
    const before = structuredClone(read());

    expect(() => engine.submitCrossToolReview({ ...initial, verdict: 'blocked', now: retriedAt }))
      .toThrow(expect.objectContaining({ code: 'REVIEW_ALREADY_SUBMITTED', httpStatus: 409 }));
    expect(read()).toStrictEqual(before);
    expect(engine.getTenantVersion(tenantId)).toBe(before.version);
  },
);

it('regression: replays the same receipt without generating new findings or advancing versions', () => {
  const { engine, receipt, read } = startReview();
  const first = receipt('left', {
    findings: [{ severity: finding.severity, summary: finding.summary, suggestedChange: finding.suggestedChange }],
    now: undefined,
  });
  engine.submitCrossToolReview(first);
  const partial = structuredClone(read());
  expect(engine.submitCrossToolReview(structuredClone(first))).toStrictEqual({ review: partial, version: 3 });

  engine.submitCrossToolReview(receipt('right', { now: secondAt }));
  const terminal = structuredClone(read());
  const replay = engine.submitCrossToolReview({
    ...first, now: retriedAt, reviewedDigestSha256: terminal.selectionDigestSha256,
    modelId: 'synthetic-author-model', modelVisibility: 'disclosed', estimatedCostCents: 20, currency: 'CNY',
  });
  expect(replay).toStrictEqual({ review: terminal, version: 4 });
  expect(read()).toStrictEqual(terminal);
  expect(engine.getTenantVersion(tenantId)).toBe(4);
});

it('regression: getReview isolates nested findings and both contract entries', () => {
  const { engine, receipt, read } = startReview();
  engine.submitCrossToolReview(receipt('left'));
  engine.submitCrossToolReview(receipt('right'));
  const snapshot = read();
  const expected = structuredClone(snapshot);
  const submitted = snapshot.toolASubmission;
  const opinion = submitted?.findings[0];
  if (!submitted || !opinion || !snapshot.contractReview) throw new Error('Missing completed review fixture');

  opinion.summary = 'Modified after reading.';
  submitted.contractEntry.verdict = 'blocked';
  snapshot.contractReview.toolB.verdict = 'blocked';
  expect(read()).toStrictEqual(expected);
});

it('regression: create, submit, replay, revise and list return detached snapshots', () => {
  const { engine, created, receipt, read, revise } = startReview();
  created.review.authorDelegation.modelId = 'modified outside the engine';
  const input = receipt('left');
  const partial = engine.submitCrossToolReview(input);
  expect(partial.review.toolASubmission?.modelId).toBe('synthetic-author-model');
  const snapshot = structuredClone(partial.review);
  if (!input.findings?.[0]) throw new Error('Missing input finding');
  input.findings[0].summary = 'modified input after submission';
  const replay = engine.submitCrossToolReview(receipt('left'));
  replay.review.toolASubmission?.findings.splice(0);
  const listed = engine.listReviews(tenantId, projectId)[0];
  if (!listed) throw new Error('Missing project review');
  listed.reviewerDelegation.currency = 'USD';
  expect(read()).toStrictEqual(snapshot);

  const result = revise();
  result.review.revisionHistory[0]?.resolutions.splice(0);
  expect(read().revisionHistory[0]?.resolutions[0]?.findingId).toBe(finding.findingId);
  expect(partial.review).toStrictEqual(snapshot);
  partial.review.revisionHistory.push({
    fromVersion: 0, toVersion: 1, newSelectionDigestSha256: wrongDigest, resolutions: [], updatedAt: createdAt,
  });
  expect(read().revisionHistory.map((r) => r.toVersion)).toEqual([2]);
  expect(engine.getReview('tenant_synth_other', result.review.reviewPairId)).toBeNull();
  expect(engine.listReviews('tenant_synth_other')).toStrictEqual([]);
});

const conflict = { code: 'REVIEW_ALREADY_SUBMITTED', httpStatus: 409 };
const mismatch = { code: 'VERSION_MISMATCH_412', httpStatus: 412 };
const attempts = [
  { name: 'identical receipt' },
  { name: 'changed verdict', fields: { verdict: 'blocked' }, error: conflict },
  { name: 'changed actor', fields: { actorId: 'actor_synth_other' }, error: conflict },
  { name: 'changed finding severity', fields: { findings: [{ ...finding, severity: 'high' }] }, error: conflict },
  { name: 'changed finding summary', fields: { findings: [{ ...finding, summary: 'The exception list needs review.' }] }, error: conflict },
  { name: 'changed finding suggestion', fields: { findings: [{ ...finding, suggestedChange: 'Name the exceptions.' }] }, error: conflict },
  { name: 'changed finding ID', fields: { findings: [{ ...finding, findingId: 'fnd_synth_replacement' }] }, error: conflict },
  { name: 'changed cost', fields: { estimatedCostCents: 99 }, error: conflict },
  { name: 'changed currency', fields: { currency: 'USD' }, error: conflict },
  { name: 'changed model', fields: { modelId: 'synthetic-new-model' }, error: conflict },
  { name: 'changed model visibility', fields: { modelVisibility: 'subscription_opaque' }, error: conflict },
  { name: 'changed client surface', fields: { clientSurface: 'mobile_ios' }, error: conflict },
  { name: 'wrong digest', fields: { reviewedDigestSha256: wrongDigest }, error: mismatch },
  { name: 'stale source version', fields: { reviewVersion: 0 }, error: mismatch },
  { name: 'authority request', fields: { requestExecutionAuthority: true }, error: { code: 'EXECUTION_AUTHORITY_TRANSFER_FORBIDDEN', httpStatus: 403 } },
  { name: 'unrelated tool', fields: { toolId: 'synthetic-outsider' }, error: { code: 'UNRECOGNIZED_REVIEWER_TOOL', httpStatus: 422 } },
] satisfies Array<{ name: string; fields?: Partial<SubmitCrossToolReviewInput>; error?: { code: string; httpStatus: number } }>;

it('regression matrix: exercises distinct review semantics against fixed state and error expectations', () => {
  const cases = new Set<string>();
  for (let variant = 0; variant < 128; variant++) {
    const reverse = Boolean(variant & 1);
    const submittedSide: Side = variant & 2 ? 'right' : 'left';
    const dual = Boolean(variant & 4);
    const revised = Boolean(variant & 8);
    const explicitDigest = Boolean(variant & 16);
    const explicitFindingId = Boolean(variant & 32);
    const verdict = variant & 64 ? 'approved' : 'changes_requested';
    const sourceVersion = revised ? 2 : 1;
    const excerpt = revised ? nextExcerpt : firstExcerpt;
    const digest = createHash('sha256').update(excerpt).digest('hex');
    const peer: Side = submittedSide === 'left' ? 'right' : 'left';
    const status = dual ? 'dual_reviewed' : 'partially_reviewed';
    const version = 3 + Number(dual) + (revised ? 3 : 0);
    const expectedTimestamp = dual ? secondAt : firstAt;

    for (const attempt of attempts) {
      const signature = JSON.stringify([
        reverse ? 'tool_b_to_tool_a' : 'tool_a_to_tool_b', submittedSide,
        status, sourceVersion, explicitDigest, explicitFindingId, verdict, attempt.fields ?? {},
      ]);
      const key = `${attempt.name} ${signature}`;
      expect(cases.has(signature), key).toBe(false);
      cases.add(signature);

      const { engine, receipt, read, revise, author } = startReview(reverse);
      if (revised) {
        engine.submitCrossToolReview(receipt('left'));
        engine.submitCrossToolReview(receipt('right'));
        expect(revise().version, key).toBe(5);
      }
      const initial = receipt(submittedSide, {
        reviewVersion: sourceVersion,
        reviewedDigestSha256: explicitDigest ? digest : undefined,
        findings: [{
          severity: finding.severity, summary: finding.summary, suggestedChange: finding.suggestedChange,
          findingId: explicitFindingId ? finding.findingId : undefined,
        }],
        verdict,
      });
      engine.submitCrossToolReview(initial);
      if (dual) engine.submitCrossToolReview(receipt(peer, {
        reviewVersion: sourceVersion, verdict: 'blocked', now: secondAt, findings: [],
      }));

      const before = structuredClone(read());
      const sideIsAuthor = author.toolId === initial.toolId;
      const accepted = sideIsAuthor ? before.toolASubmission : before.toolBSubmission;
      expect(before, key).toMatchObject({ version, status, sourceVersion, selectionDigestSha256: digest, updatedAt: expectedTimestamp });
      expect(accepted, key).toMatchObject({
        verdict, submittedAt: firstAt, reviewVersion: sourceVersion, reviewedDigestSha256: digest,
        findings: [{
          severity: finding.severity, summary: finding.summary, suggestedChange: finding.suggestedChange,
          findingId: explicitFindingId ? finding.findingId : expect.any(String),
        }],
      });
      if (dual) {
        expect(before.contractReview, key).toMatchObject({
          targetVersionDigest: digest,
          toolA: { verdict: sideIsAuthor ? verdict : 'blocked' },
          toolB: { verdict: sideIsAuthor ? 'blocked' : verdict },
        });
      } else {
        expect(before.contractReview, key).toBeNull();
      }

      const replay = { ...initial, ...attempt.fields };
      if (attempt.error) {
        expect(() => engine.submitCrossToolReview(replay), key).toThrow(expect.objectContaining(attempt.error));
      } else {
        expect(engine.submitCrossToolReview(replay), key).toStrictEqual({ review: before, version });
      }
      expect(read(), key).toStrictEqual(before);
      expect(engine.getTenantVersion(tenantId), key).toBe(version);
    }
  }
  expect(cases.size).toBe(2048);
  console.log(`R7D_CASES=${cases.size}`);
});
