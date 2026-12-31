import { describe, expect, it } from 'vitest';
import { buildBatchExecutionPlan, buildTopologicalWaves, classifyIssueRisk, isRedTierPath, isSharedPrimitivePath,
  isStage01ForbiddenPath, NoConflictInvariantError,
  PlanCycleError, STAGE01_FORBIDDEN_PATHS, triageBacklog } from '../src';
import type { BacklogIssue, ExecutionUnit } from '../src';
import { issue, nowIso } from './helpers/local-git-harness';

const plan = (issues: readonly BacklogIssue[], cap?: number) =>
  buildBatchExecutionPlan(triageBacklog({ repoSlug: 'test/mip', issues }, {}, nowIso), cap);

describe('M2 deterministic planner', () => {
  it('batches bounded same-module changes and verifies shared-first, disjoint waves', () => {
    const result = plan([
      issue(1, ['src/lib/a.ts']), issue(2, ['src/lib/b.ts']), issue(3, ['src/lib/c.ts']),
      issue(4, ['src/tools/x.ts']), issue(5, ['packages/widget/package.json']),
    ], 2);
    expect(result.units.find(({ issueNumbers }) => issueNumbers.includes(1))).toMatchObject({
      kind: 'SameModuleBatchUnit', issueNumbers: [1, 2], dependsOnUnitIds: ['unit-5'],
    });
    expect(result.waves).toEqual([['unit-5'], ['unit-1-2', 'unit-4'], ['unit-3']]);
    expect(result.noConflictInvariantVerified).toBe(true);
  });

  it('classifies all frozen paths as red and canonicalizes ambiguous path inputs fail closed', () => {
    expect(STAGE01_FORBIDDEN_PATHS).toHaveLength(14);
    for (const path of STAGE01_FORBIDDEN_PATHS) expect(classifyIssueRisk(issue(1, [`./${path}`])).riskTier).toBe('red');
    expect(classifyIssueRisk(issue(1, ['src/ui/harness/base.ts'])).riskTier).toBe('yellow');
    expect(classifyIssueRisk(issue(1, ['src/module/a.ts', 'src/module/b.ts'])).riskTier).toBe('green');
    expect(classifyIssueRisk(issue(1, ['src/module/../other/a.ts'])).riskTier).toBe('red');
    expect(isStage01ForbiddenPath('../unsafe.ts')).toBe(true);
    expect(isRedTierPath('../unsafe.ts')).toBe(true);
    expect(isSharedPrimitivePath('../unsafe.ts')).toBe(true);
    expect(classifyIssueRisk(issue(1, ['src/domain/reconciliation/billing.ts'])).riskTier).toBe('red');
  });

  it.each([
    ['Contracts/identity.ts', true], ['App/Cockpit/page.plane1.tsx', true],
    ['SRC/policy/delegation.ts', false], ['DB/Migrations/001.sql', false],
  ])('quarantines case-folded %s exactly as its canonical path', (path, stage01) => {
    expect(isStage01ForbiddenPath(`./${path}`)).toBe(stage01);
    expect(isRedTierPath(`./${path}`)).toBe(true);
    expect(plan([issue(1, [path])]).redQuarantinedQueue[0]?.issue.number).toBe(1);
  });

  it('classifies CI, auth, routing and approval paths as red and new manifest aliases as serial', () => {
    for (const path of ['.GitHub/Workflows/ci.yml', '.github/Actions/check/action.yml', 'App/(Auth)/page.tsx',
      'APP/API/PLANE1/route.ts', 'Packages/plane1-cockpit-runtime/src/Confirm-Ticket.ts',
      'packages/plane1-multi-issue-pipeline/src/APPROVAL-RECEIPT.ts']) {
      expect(classifyIssueRisk(issue(1, [path])).riskTier).toBe('red');
    }
    for (const path of ['PNPM-Workspace.yaml', 'nested/Package-lock.json', 'Yarn.lock',
      'Next.Config.ts', 'Next.Config.mjs', 'Next.Config.js']) {
      expect(plan([issue(1, [path])]).units[0]?.kind).toBe('SharedPrimitiveSerialUnit');
    }
    const aliases = plan([issue(1, ['SRC/Mod/x.ts']), issue(2, ['src/mod/y.ts'])]);
    expect(aliases.units.map(({ issueNumbers, conflictDomains }) => ({ issueNumbers, conflictDomains })))
      .toEqual([{ issueNumbers: [1, 2], conflictDomains: ['src/mod'] }]);
  });

  it('quarantines protected title and body mentions even when declared paths look green', () => {
    expect(classifyIssueRisk(issue(1, ['src/mod/a.ts'], { title: 'Fix (App/Cockpit/page.plane1.tsx).' })).riskTier).toBe('red');
    expect(classifyIssueRisk(issue(1, ['src/mod/a.ts'], { body: 'Please update `contracts/identity.ts`.' })).riskTier).toBe('red');
    expect(classifyIssueRisk(issue(1, ['src/mod/a.ts'], { body: 'See https://example.invalid/contracts/identity.ts' })).riskTier).toBe('green');
  });

  it('reports dependencies blocked by excluded buckets, red issues and missing issues transitively', () => {
    const result = plan([
      issue(1, ['src/policy/check.ts']),
      issue(2, ['src/noise/file.ts'], { title: '[auto] build report' }),
      issue(3, ['src/blocked/a.ts'], { dependsOnIssueNumbers: [1, 2, 99] }),
      issue(4, ['src/one/a.ts', 'src/two/b.ts'], { dependsOnIssueNumbers: [3] }),
      issue(5, ['src/available/fix.ts']),
    ]);
    expect(result.redQuarantinedQueue.map(({ issue }) => issue.number)).toEqual([1]);
    expect(result.blockedIssues?.map(({ issue, status, unavailableIssueNumbers }) =>
      [issue.number, status, unavailableIssueNumbers])).toEqual([
      [3, 'blocked_dependency', [1, 2, 99]], [4, 'blocked_dependency', [3]],
    ]);
    expect(result.waves).toEqual([['unit-5']]);
  });

  it('honors transitive explicit upstreams and serializes shared work without adding dependency cycles', () => {
    const result = plan([
      issue(1, ['src/one/a.ts']),
      issue(2, ['src/two/a.ts'], { dependsOnIssueNumbers: [1] }),
      issue(3, ['next.config.mjs'], { dependsOnIssueNumbers: [2] }),
      issue(4, ['src/four/a.ts']),
      issue(5, ['pnpm-workspace.yaml'], { dependsOnIssueNumbers: [4] }),
      issue(6, ['src/six/a.ts']),
    ]);
    const positions = new Map(result.waves.flatMap((wave, index) => wave.map((id) => [id, index] as const)));
    expect(positions.get('unit-1')!).toBeLessThan(positions.get('unit-2')!);
    expect(positions.get('unit-2')!).toBeLessThan(positions.get('unit-3')!);
    expect(positions.get('unit-4')!).toBeLessThan(positions.get('unit-5')!);
    expect(positions.get('unit-3')).not.toBe(positions.get('unit-5'));
    expect(positions.get('unit-3')!).toBeLessThan(positions.get('unit-6')!);
    expect(positions.get('unit-5')!).toBeLessThan(positions.get('unit-6')!);
  });

  it('rejects cycles and a same-wave domain collision', () => {
    expect(() => plan([
      issue(1, ['src/a/one.ts'], { dependsOnIssueNumbers: [2] }),
      issue(2, ['src/a/two.ts'], { dependsOnIssueNumbers: [1] }),
    ])).toThrow(PlanCycleError);
    const a = { unitId: 'a', issueNumbers: [], issues: [], conflictDomains: ['src/a'], dependsOnUnitIds: [],
      kind: 'IsolatedParallelUnit', riskTier: 'green', requiresPlanApproval: false } satisfies ExecutionUnit;
    expect(() => buildTopologicalWaves([a, { ...a, unitId: 'b', conflictDomains: ['src/a/sub'] }]))
      .toThrow(NoConflictInvariantError);
  });
});
