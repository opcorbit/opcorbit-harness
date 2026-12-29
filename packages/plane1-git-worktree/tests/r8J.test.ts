import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DiffReviewEngine,
  DiffReviewError,
  InMemoryGitWorktreeRepository,
  type InlineDiffComment,
  type WorkerFixPromptContext,
} from '../src/index';

const fixtureTime = '2026-01-05T12:00:00.000Z';
const tenantId = 'tenant-alpha';
const worktreeId = 'worktree-alpha';
const context: WorkerFixPromptContext = {
  repoName: 'synthetic-repo',
  worktreePath: '/synthetic/r8j/worktree',
  branchName: 'review/fixtures',
  baseRef: 'refs/heads/main',
  dispatchBatchId: 'batch-review',
};
const modes = [
  { name: 'preview', transitionToDispatched: false },
  { name: 'dispatch', transitionToDispatched: true },
] as const;

type RejectCode = Extract<
  DiffReviewError['code'],
  'DIFF_REVIEW_ERROR' | 'INVALID_COMMENT_STATE'
>;

function fixture() {
  const repository = new InMemoryGitWorktreeRepository();
  const dispatch = vi.spyOn(repository, 'markCommentsDispatched');
  const run = vi.fn(() => {
    throw new Error('Process execution is outside this test');
  });
  return { repository, dispatch, run, engine: new DiffReviewEngine({ repository, runner: { run } }) };
}

type Fixture = ReturnType<typeof fixture>;

function addComment(
  { engine }: Fixture,
  id: string,
  overrides: Partial<Parameters<DiffReviewEngine['addComment']>[0]> = {},
) {
  return engine.addComment({
    id,
    tenantId,
    worktreeId,
    filePath: 'src/alpha.ts',
    side: 'new',
    lineNumber: 4,
    body: 'Keep the inspected invariant.',
    authorId: 'reviewer-alpha',
    codeSnippet: 'const answer = 42;',
    diffHunkHeader: '@@ -4,1 +4,1 @@',
    ...overrides,
  });
}

function readStored({ repository }: Fixture, comments: readonly InlineDiffComment[]) {
  return Promise.all(comments.map((comment) =>
    repository.getCommentById(comment.id, comment.tenantId)));
}

async function expectRejected(
  subject: Fixture,
  stored: readonly InlineDiffComment[],
  input: readonly InlineDiffComment[],
  batchContext: WorkerFixPromptContext,
  code: RejectCode = 'DIFF_REVIEW_ERROR',
) {
  const before = await readStored(subject, stored);
  const [outcome] = await Promise.allSettled([
    subject.engine.buildWorkerFixPrompt(input, batchContext),
  ]);
  expect.soft(outcome.status).toBe('rejected');
  if (outcome.status === 'rejected') {
    expect(outcome.reason).toBeInstanceOf(DiffReviewError);
    expect(outcome.reason).toMatchObject({ code });
  }
  expect.soft(subject.dispatch).not.toHaveBeenCalled();
  expect.soft(await readStored(subject, stored)).toEqual(before);
  expect(subject.run).not.toHaveBeenCalled();
}

async function expectAccepted(
  subject: Fixture,
  input: readonly InlineDiffComment[],
  ordered: readonly InlineDiffComment[],
  batchContext: WorkerFixPromptContext,
) {
  const batch = await subject.engine.buildWorkerFixPrompt(input, batchContext);
  const transitions = batchContext.transitionToDispatched ?? true;
  const ids = ordered.map((comment) => comment.id);

  expect(batch).toMatchObject({
    batchId: context.dispatchBatchId,
    generatedAt: fixtureTime,
    repoName: context.repoName,
    worktreePath: context.worktreePath,
    branchName: context.branchName,
    baseRef: context.baseRef,
    commentIds: ids,
    items: ordered.map((comment) => ({
      commentId: comment.id,
      filePath: comment.filePath,
      side: comment.side,
      lineNumber: comment.lineNumber,
      endLineNumber: comment.endLineNumber,
      severity: comment.severity,
      body: comment.body,
      hunkHeader: comment.diffHunkHeader,
      snippet: comment.codeSnippet,
      previousStatus: comment.status,
      nextStatus: transitions ? 'dispatched' : comment.status,
    })),
    transitions: transitions ? ordered.map((comment) => ({
      commentId: comment.id,
      from: comment.status,
      to: 'dispatched',
      at: fixtureTime,
    })) : [],
  });
  const checklist = batch.promptMarkdown.split('\n').filter((line) => line.startsWith('- [ ]'));
  expect(checklist).toHaveLength(ids.length);
  for (const [index, comment] of ordered.entries()) {
    expect(checklist[index]).toContain(`Resolve \`${comment.id}\``);
    expect(batch.promptMarkdown).toContain(`  - Feedback: ${comment.body}`);
  }

  if (transitions) {
    expect(subject.dispatch).toHaveBeenCalledExactlyOnceWith(
      ids, batch.batchId, fixtureTime, tenantId,
    );
    expect(await readStored(subject, ordered)).toEqual(ordered.map((comment) => ({
      ...comment,
      status: 'dispatched',
      dispatchBatchId: batch.batchId,
      dispatchedAt: fixtureTime,
      updatedAt: fixtureTime,
    })));
  } else {
    expect(subject.dispatch).not.toHaveBeenCalled();
    expect(await readStored(subject, ordered)).toEqual(ordered);
  }
  expect(subject.run).not.toHaveBeenCalled();
}

interface BatchScenario {
  name: string;
  contextWorktree?: string;
  second?: Partial<InlineDiffComment>;
  duplicate?: 'exact' | 'conflicting';
  rejection?: RejectCode;
}

const mixedWorktree = {
  name: 'mixed worktrees',
  contextWorktree: worktreeId,
  second: { worktreeId: 'worktree-beta' },
  rejection: 'DIFF_REVIEW_ERROR',
} as const satisfies BatchScenario;

const invalidBatches = [
  mixedWorktree,
  { ...mixedWorktree, name: 'mixed worktrees without context ID', contextWorktree: undefined },
  {
    name: 'mixed tenants in the same worktree',
    contextWorktree: worktreeId,
    second: { tenantId: 'tenant-beta' },
    rejection: 'DIFF_REVIEW_ERROR',
  },
  { name: 'mismatched context ID', contextWorktree: 'worktree-beta', rejection: 'DIFF_REVIEW_ERROR' },
  { name: 'explicit empty context ID', contextWorktree: '', rejection: 'DIFF_REVIEW_ERROR' },
  { name: 'identical repeated ID', contextWorktree: worktreeId, duplicate: 'exact', rejection: 'DIFF_REVIEW_ERROR' },
  { name: 'conflicting repeated ID', contextWorktree: worktreeId, duplicate: 'conflicting', rejection: 'DIFF_REVIEW_ERROR' },
] as const satisfies readonly BatchScenario[];

async function makeBatch(
  scenario: BatchScenario,
  overrides: Partial<Parameters<DiffReviewEngine['addComment']>[0]>,
  transitionToDispatched: boolean,
) {
  const subject = fixture();
  const first = await addComment(subject, 'first', overrides);
  const second = await addComment(subject, 'second', {
    ...overrides,
    authorId: 'reviewer-beta',
    body: 'Add an example for a boundary value.',
    ...scenario.second,
  });
  const stored = [first, second];
  const input = [...stored];
  if (scenario.duplicate === 'exact') {
    input.push({ ...first });
  } else if (scenario.duplicate === 'conflicting') {
    input.push({ ...first, filePath: 'src/z-other.ts', body: 'Change the original feedback.' });
  }
  const batchContext = { ...context, worktreeId: scenario.contextWorktree, transitionToDispatched };
  return { subject, stored, input, batchContext };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(fixtureTime);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('R8J worker fix prompt ownership', () => {
  it.each(modes)('baseline preserves legal items and sort order in $name', async (mode) => {
    const subject = fixture();
    const last = await addComment(subject, 'last', { filePath: 'src/zeta.py' });
    const laterLine = await addComment(subject, 'later', { lineNumber: 13, endLineNumber: 15 });
    const oldSide = await addComment(subject, 'old', { side: 'old', severity: 'blocker' });
    const earlyId = await addComment(subject, 'a-new', { authorId: 'reviewer-beta' });
    const laterId = await addComment(subject, 'b-new');
    await subject.repository.markCommentsDispatched([oldSide.id], 'previous', fixtureTime, tenantId);
    const dispatched = await subject.repository.getCommentById(oldSide.id, tenantId);
    expect(dispatched?.status).toBe('dispatched');
    if (dispatched === null) throw new Error('Missing seeded dispatched comment');
    subject.dispatch.mockClear();

    const input = Object.freeze([last, dispatched, laterLine, laterId, earlyId]);
    await expectAccepted(subject, input, [earlyId, laterId, dispatched, laterLine, last], {
      ...context,
      ...(mode.name === 'preview' ? { transitionToDispatched: false } : { worktreeId }),
    });
  });

  describe.each(modes)('$name', ({ transitionToDispatched }) => {
    it.each(invalidBatches)('rejects $name as a whole batch', async (scenario) => {
      const { subject, stored, input, batchContext } = await makeBatch(
        scenario, {}, transitionToDispatched,
      );
      await expectRejected(subject, stored, input, batchContext, scenario.rejection);
    });

    it('retains empty and resolved batch rejection', async () => {
      const subject = fixture();
      const open = await addComment(subject, 'open');
      const previous = await addComment(subject, 'resolved');
      const resolved = await subject.engine.resolveComment(previous.id, {
        resolvedBy: 'reviewer-beta',
      }, tenantId);
      const batchContext = { ...context, worktreeId, transitionToDispatched };
      await expectRejected(subject, [open, resolved], [], batchContext);
      await expectRejected(
        subject, [open, resolved], [open, resolved], batchContext, 'INVALID_COMMENT_STATE',
      );
    });
  });

  it('checks at least 1024 deterministic business inputs against fixture outcomes', async () => {
    const scenarios: readonly BatchScenario[] = [
      { name: 'matching context ID', contextWorktree: worktreeId },
      { name: 'implicit worktree' },
      ...invalidBatches,
    ];
    const sides = ['new', 'old'] as const;
    const severities = ['suggestion', 'blocker'] as const;
    const anchors = ['src/rules.ts', 'lib/price.py', 'docs/guide.md', 'test/amount.rs']
      .flatMap((filePath) => [2, 9, 17, 41].flatMap((lineNumber) =>
        sides.flatMap((side) => severities.map((severity) => ({
          filePath,
          lineNumber,
          endLineNumber: side === 'new' ? lineNumber + 2 : undefined,
          side,
          severity,
          body: severity === 'blocker' ? 'Validate the limit.' : 'Clarify the example.',
        })))));

    const signatures = new Set<string>();
    for (const scenario of scenarios) {
      for (const anchor of anchors) {
        for (const mode of modes) {
          const { subject, stored, input, batchContext } = await makeBatch(
            scenario, anchor, mode.transitionToDispatched,
          );
          const signature = JSON.stringify([
            batchContext.worktreeId,
            batchContext.transitionToDispatched,
            input.map((comment) => [
              input.findIndex((other) => other.id === comment.id),
              comment.tenantId, comment.worktreeId, comment.filePath, comment.side,
              comment.lineNumber, comment.endLineNumber, comment.severity, comment.body,
            ]),
          ]);
          expect(signatures.has(signature)).toBe(false);
          signatures.add(signature);

          if (scenario.rejection) {
            await expectRejected(subject, stored, input, batchContext, scenario.rejection);
          } else {
            // These fixtures share their anchor; the seeded first ID sorts before the second.
            await expectAccepted(subject, [...input].reverse(), stored, batchContext);
          }
        }
      }
    }
    expect(signatures.size).toBeGreaterThanOrEqual(1024);
    console.log(`R8J_CASES=${signatures.size}`);
  });
});
