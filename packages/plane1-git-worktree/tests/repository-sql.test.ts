import { describe, expect, it } from 'vitest';
import {
  InMemoryGitWorktreeRepository,
  PgGitWorktreeRepository,
  PLANE1_GIT_WORKTREE_MIGRATION_PATH,
  ProtectedBranchError,
  readPlane1GitWorktreeMigrationSql,
  type PgQueryExecutor,
  type PgQueryResult,
} from '../src/index';

describe('plane1 PG18 migration & repositories', () => {
  it('provides an idempotent PG18 DDL migration in the isolated plane1 schema with all 4 tables and safety constraints', async () => {
    expect(PLANE1_GIT_WORKTREE_MIGRATION_PATH).toContain(
      '001_plane1_git_worktree.sql',
    );
    const sql = await readPlane1GitWorktreeMigrationSql();

    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS plane1;');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.repos');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.worktrees');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.diff_comments');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.pr_links');
    expect(sql).toContain('plane1_worktrees_no_protected_child_chk');
    expect(sql).toContain('plane1_pr_links_auto_merge_blocked_chk');
    expect(sql).toContain('auto_merge_blocked = TRUE');
    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
  });

  it('executes strictly parameterized SQL against plane1.* tables in PgGitWorktreeRepository', async () => {
    const queries: Array<{ text: string; values?: readonly unknown[] }> = [];
    const now = new Date('2026-12-28T12:00:00Z');

    const fakePg: PgQueryExecutor = {
      async query<TRow = Record<string, unknown>>(
        text: string,
        values?: readonly unknown[],
      ): Promise<PgQueryResult<TRow>> {
        queries.push({ text, values });

        if (text.includes('INSERT INTO plane1.repos')) {
          return {
            rows: [
              {
                id: values?.[0],
                tenant_id: values?.[1],
                name: values?.[2],
                root_path: values?.[3],
                git_dir: values?.[4],
                default_branch: values?.[5],
                remote_url: values?.[6],
                worktree_base_dir: values?.[7],
                metadata: {},
                created_at: now,
                updated_at: now,
              } as TRow,
            ],
          };
        }

        if (text.includes('INSERT INTO plane1.worktrees')) {
          return {
            rows: [
              {
                id: values?.[0],
                tenant_id: values?.[1],
                repo_id: values?.[2],
                worktree_path: values?.[3],
                branch_name: values?.[4],
                base_ref: values?.[5],
                head_sha: values?.[6],
                is_main_worktree: values?.[7],
                status: values?.[8],
                dirty_count: values?.[9],
                ahead_count: values?.[10],
                behind_count: values?.[11],
                assigned_worker_id: values?.[12],
                metadata: {},
                created_at: now,
                updated_at: now,
                removed_at: null,
              } as TRow,
            ],
          };
        }

        if (text.includes('INSERT INTO plane1.diff_comments')) {
          return {
            rows: [
              {
                id: values?.[0],
                tenant_id: values?.[1],
                worktree_id: values?.[2],
                file_path: values?.[3],
                side: values?.[4],
                line_number: values?.[5],
                end_line_number: values?.[6],
                body: values?.[7],
                severity: values?.[8],
                status: 'open',
                author_id: values?.[9],
                code_snippet: values?.[10],
                diff_hunk_header: values?.[11],
                dispatch_batch_id: null,
                dispatched_at: null,
                resolved_at: null,
                resolved_by: null,
                resolution_note: null,
                created_at: now,
                updated_at: now,
              } as TRow,
            ],
          };
        }

        if (text.includes('INSERT INTO plane1.pr_links')) {
          return {
            rows: [
              {
                id: values?.[0],
                tenant_id: values?.[1],
                repo_id: values?.[2],
                worktree_id: values?.[3],
                pr_number: values?.[4],
                pr_url: values?.[5],
                title: values?.[6],
                head_branch: values?.[7],
                base_branch: values?.[8],
                state: values?.[9],
                is_draft: values?.[10],
                mergeable: values?.[11],
                merge_state_status: values?.[12],
                review_decision: values?.[13],
                checks_summary: { overallStatus: 'pass' },
                auto_merge_blocked: true,
                last_synced_at: now,
                created_at: now,
                updated_at: now,
              } as TRow,
            ],
          };
        }

        return { rows: [] };
      },
    };

    const pgRepo = new PgGitWorktreeRepository(fakePg);
    await pgRepo.applyMigration();

    const repo = await pgRepo.upsertRepo({
      id: 'repo_1',
      name: 'demo',
      rootPath: '/srv/repos/demo',
      gitDir: '/srv/repos/demo/.git',
      defaultBranch: 'main',
      remoteUrl: 'https://github.com/opcorbit/demo.git',
      worktreeBaseDir: '/srv/worktrees',
    });
    expect(repo.id).toBe('repo_1');

    await expect(
      pgRepo.createWorktree({
        repoId: 'repo_1',
        worktreePath: '/srv/worktrees/main',
        branchName: 'main',
        baseRef: 'origin/main',
        headSha: 'abc123',
        isMainWorktree: false,
      }),
    ).rejects.toThrow(ProtectedBranchError);

    const wt = await pgRepo.createWorktree({
      id: 'wt_1',
      repoId: 'repo_1',
      worktreePath: '/srv/worktrees/feat-1',
      branchName: 'feat/one',
      baseRef: 'origin/main',
      headSha: 'abc123',
      isMainWorktree: false,
    });
    expect(wt.branchName).toBe('feat/one');

    const comment = await pgRepo.createComment({
      id: 'cmt_1',
      worktreeId: 'wt_1',
      filePath: 'src/index.ts',
      side: 'new',
      lineNumber: 12,
      endLineNumber: null,
      body: 'Add error check here',
      severity: 'major',
      authorId: 'reviewer-1',
      codeSnippet: null,
      diffHunkHeader: '@@ -10,3 +10,5 @@',
    });
    expect(comment.status).toBe('open');

    const pr = await pgRepo.upsertPrLink({
      id: 'pr_1',
      repoId: 'repo_1',
      worktreeId: 'wt_1',
      prNumber: 7,
      prUrl: 'https://github.com/opcorbit/demo/pull/7',
      title: 'feat: demo',
      headBranch: 'feat/one',
      baseBranch: 'main',
      state: 'OPEN',
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED',
      checksSummary: { overallStatus: 'pass' },
    });
    expect(pr.autoMergeBlocked).toBe(true);

    // Every repository query uses parameterized bindings ($1, $2, ...)
    const crudQueries = queries.slice(1);
    expect(crudQueries.length).toBe(4);
    for (const q of crudQueries) {
      expect(q.text).toContain('plane1.');
      expect(q.text).toContain('$1');
      expect(Array.isArray(q.values)).toBe(true);
    }
  });

  it('enforces tenant isolation in InMemoryGitWorktreeRepository', async () => {
    const repoStore = new InMemoryGitWorktreeRepository();
    const tenantARepo = await repoStore.upsertRepo({
      tenantId: 'tenant-a',
      name: 'shared-name',
      rootPath: '/srv/repos/a',
      gitDir: '/srv/repos/a/.git',
      defaultBranch: 'main',
      remoteUrl: null,
      worktreeBaseDir: null,
    });
    await repoStore.upsertRepo({
      tenantId: 'tenant-b',
      name: 'shared-name',
      rootPath: '/srv/repos/b',
      gitDir: '/srv/repos/b/.git',
      defaultBranch: 'main',
      remoteUrl: null,
      worktreeBaseDir: null,
    });

    expect(await repoStore.getRepoById(tenantARepo.id, 'tenant-b')).toBeNull();
    expect(await repoStore.listRepos('tenant-a')).toHaveLength(1);
    expect(await repoStore.listRepos('tenant-b')).toHaveLength(1);
  });
});
