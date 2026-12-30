import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { applyTriageProposal, classifyIssueRisk, FileBackedConsumedNonceStore, GhIssueAdapter, HumanApprovalVerifier,
  signHumanApprovalReceipt, triageBacklog } from '../src';
import type { HumanApprovalReceipt, MipHealthResponse } from '../src';
import { issue, nowIso } from './helpers/local-git-harness';

describe('M1 triage and approval', () => {
  it('keeps the frozen health DTO literal and readonly run IDs', () => {
    expectTypeOf<MipHealthResponse['notice']>().toEqualTypeOf<
      '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）'
    >();
    expectTypeOf<MipHealthResponse['activeRunIds']>().toEqualTypeOf<readonly string[]>();
  });

  it('applies priority precedence, open-PR exemption and canonical ordering', () => {
    const issues = [
      issue(6, [], { labels: ['nice-to-have'] }),
      issue(5, [], { updatedAt: '2026-10-31T12:00:00.000Z' }),
      issue(4, [], { updatedAt: '2026-10-01T12:00:00.000Z' }),
      issue(3, [], { updatedAt: '2026-10-01T12:00:00.000Z', linkedPullRequests: [{ number: 9, state: 'OPEN' }] }),
      issue(2, [], { updatedAt: '2026-10-01T12:00:00.000Z', labels: ['BLOCKER', 'p2'] }),
      issue(1, [], { title: '[AuTo] CI result', labels: ['priority/p0'] }),
      issue(7, [], { title: 'Workflow alert', authorIsBot: true }),
    ];
    const snapshot = { repoSlug: 'test/mip', issues };
    const result = triageBacklog(snapshot, {}, nowIso);
    expect(result).toEqual(triageBacklog({ ...snapshot, issues: [...issues].reverse() }, {}, nowIso));
    expect(result.issues.map(({ bucket }) => bucket)).toEqual(
      ['Noise', 'P0-Now', 'P1-Batch', 'Stale', 'Stale', 'P2-Icebox', 'Noise']);
    expect(result.proposedMutations).toEqual([
      { kind: 'close_issue', issueNumber: 4 },
      { kind: 'add_label', issueNumber: 5, label: 'status/stale' },
    ]);
    expect(result.remoteWritesExecuted).toBe(0);
    expect(result.status).toBe('proposed');
  });

  it('has durable nonce exclusivity across verifier instances and rejects changed proposal contents', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mip-nonces-'));
    try {
      const key = randomBytes(32);
      const now = Date.now();
      const verifiers = [1, 2].map(() => new HumanApprovalVerifier(key,
        new FileBackedConsumedNonceStore(directory), () => now));
      const verifier = verifiers[0]!;
      const proposal = triageBacklog({ repoSlug: 'test/mip', issues: [] }, {}, nowIso);
      const claims = {
        v: 1 as const, protocol: 'mip_appr.v1' as const, action: 'triage_apply' as const,
        receiptId: randomUUID(), targetId: proposal.proposalId, payloadSha256: proposal.proposalSha256,
        approvedBy: 'reviewer', nonce: randomUUID(), issuedAtMs: now, expiresAtMs: now + 60_000,
      };
      const receipt = signHumanApprovalReceipt(key, claims);
      expect(() => signHumanApprovalReceipt(key, { ...claims, expiresAtMs: now + 60_001 })).toThrow();
      const execute = vi.fn(async () => 0);
      await expect(applyTriageProposal({ ...proposal, proposedMutations: [{ kind: 'close_issue', issueNumber: 5 }] },
        receipt, { verifier, execute })).rejects.toMatchObject({ code: 'ERR_APPROVAL_MISMATCH' });
      await expect(new GhIssueAdapter().mutationExecutor(verifier).execute(proposal))
        .rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      const results = await Promise.allSettled(verifiers.map((instance) =>
        applyTriageProposal(proposal, receipt, { verifier: instance, execute })));
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(execute).toHaveBeenCalledTimes(1);
      const restarted = new HumanApprovalVerifier(key, new FileBackedConsumedNonceStore(directory), () => now);
      await expect(applyTriageProposal(proposal, receipt, { verifier: restarted, execute }))
        .rejects.toMatchObject({ code: 'ERR_APPROVAL_REPLAYED' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('blocks fresh approvals for an applied proposal and concurrent distinct receipts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mip-applied-'));
    try {
      const key = randomBytes(32);
      const now = Date.now();
      const verifier = new HumanApprovalVerifier(key, new FileBackedConsumedNonceStore(directory), () => now);
      const proposed = triageBacklog({ repoSlug: 'test/mip', issues: [
        issue(1, ['src/fix/a.ts'], { updatedAt: '2026-09-01T12:00:00.000Z' }),
      ] }, {}, nowIso);
      const receipt = () => signHumanApprovalReceipt(key, {
        v: 1, protocol: 'mip_appr.v1', action: 'triage_apply', receiptId: randomUUID(),
        nonce: randomUUID(), targetId: proposed.proposalId, payloadSha256: proposed.proposalSha256,
        approvedBy: 'reviewer', issuedAtMs: now, expiresAtMs: now + 60_000,
      });
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<number>();
      const execute = vi.fn(() => { started.resolve(); return finish.promise; });
      const attempt = (approval: HumanApprovalReceipt) => applyTriageProposal(proposed, approval, { verifier, execute });
      const running = attempt(receipt());
      await started.promise;
      try {
        await expect(attempt(receipt())).rejects.toMatchObject({ code: 'ERR_TRIAGE_ALREADY_APPLIED' });
      } finally {
        finish.resolve(1);
      }
      const applied = await running;
      expect(applied).toMatchObject({ status: 'applied', remoteWritesExecuted: 1 });
      await expect(applyTriageProposal(applied, receipt(), { verifier, execute }))
        .rejects.toMatchObject({ code: 'ERR_TRIAGE_ALREADY_APPLIED' });
      await expect(attempt(receipt())).rejects.toMatchObject({ code: 'ERR_TRIAGE_ALREADY_APPLIED' });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('M1 GitHub backlog adapter', () => {
  const githubIssue = (number: number, body: string, hasNextPage = false) => ({
    number, title: `Issue ${number}`, body, author: null, updatedAt: '2026-09-01T12:00:00.000Z',
    labels: { nodes: [], pageInfo: { hasNextPage: false } },
    closedByPullRequestsReferences: { nodes: [null, { number: 100, state: 'OPEN' }], pageInfo: { hasNextPage } },
  });
  const page = (nodes: ReturnType<typeof githubIssue>[], endCursor: string | null) => ({
    exitCode: 0, stderr: '', stdout: JSON.stringify({ data: { repository: {
      issues: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
    } } }),
  });

  it('paginates issues, filters null closing references, and extracts protected Markdown paths', async () => {
    const bodies = [
      'Paths: `app/cockpit/page.plane1.tsx`.',
      'Please update `contracts/identity.ts`.',
      'Affected files:\n\n- SRC/policy/delegation.ts,\n- [ ] `DB/Migrations/001.sql`);\n1. (.github/Actions/build/action.yml].\n\nDetails follow.',
    ];
    const run = vi.fn().mockResolvedValueOnce(page([githubIssue(1, bodies[0]!)], 'cursor'))
      .mockResolvedValueOnce(page([githubIssue(2, bodies[1]!), githubIssue(3, bodies[2]!)], null));
    const snapshot = await new GhIssueAdapter({ run }).fetchOpenBacklog('test/mip');
    expect(run.mock.calls[0]?.[1].some((argument: string) =>
      argument.includes('closedByPullRequestsReferences(first: 50) { nodes { number state } pageInfo { hasNextPage } }')))
      .toBe(true);
    expect(run.mock.calls[1]?.[1]).toContain('after=cursor');
    expect(snapshot.issues.map(({ paths }) => paths)).toEqual([
      ['app/cockpit/page.plane1.tsx'], ['contracts/identity.ts'],
      ['SRC/policy/delegation.ts', 'DB/Migrations/001.sql', '.github/Actions/build/action.yml'],
    ]);
    expect(snapshot.issues[0]?.linkedPullRequests).toEqual([{ number: 100, state: 'OPEN' }]);
    expect(snapshot.issues.map((entry) => classifyIssueRisk(entry).riskTier)).toEqual(['red', 'red', 'red']);
    expect(triageBacklog(snapshot, {}, nowIso).issues.map(({ bucket }) => bucket)).toEqual(Array(3).fill('P1-Batch'));
  });

  it('fails closed when linked pull request pagination would be incomplete', async () => {
    const run = vi.fn().mockResolvedValue(page([githubIssue(1, '', true)], null));
    await expect(new GhIssueAdapter({ run }).fetchOpenBacklog('test/mip')).rejects.toThrow('incomplete linked pull request set');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
