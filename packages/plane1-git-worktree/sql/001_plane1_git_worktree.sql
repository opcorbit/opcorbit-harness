-- OpcOrbit Plane 1 PostgreSQL 18 Migration (`001_plane1_git_worktree.sql`)
-- Scope: R1-06 Multi-Repo Registry, Isolated Git Worktree Lifecycle,
--        Line-Level Diff Review Comments & GitHub PR Links.
-- Isolated under dedicated `plane1` schema; 100% idempotent DDL.

BEGIN;

CREATE SCHEMA IF NOT EXISTS plane1;

-- 1. Registered Git Repositories (`plane1.repos`)
CREATE TABLE IF NOT EXISTS plane1.repos (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  git_dir TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  remote_url TEXT,
  worktree_base_dir TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_repos_id_nonempty_chk CHECK (length(trim(id)) > 0),
  CONSTRAINT plane1_repos_tenant_nonempty_chk CHECK (length(trim(tenant_id)) > 0),
  CONSTRAINT plane1_repos_name_nonempty_chk CHECK (length(trim(name)) > 0),
  CONSTRAINT plane1_repos_root_path_nonempty_chk CHECK (length(trim(root_path)) > 0),
  CONSTRAINT plane1_repos_git_dir_nonempty_chk CHECK (length(trim(git_dir)) > 0),
  CONSTRAINT plane1_repos_default_branch_nonempty_chk CHECK (length(trim(default_branch)) > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS plane1_repos_tenant_root_path_uidx
  ON plane1.repos (tenant_id, root_path);
CREATE INDEX IF NOT EXISTS plane1_repos_tenant_idx
  ON plane1.repos (tenant_id, created_at DESC);

-- 2. Isolated Git Worktrees (`plane1.worktrees`)
CREATE TABLE IF NOT EXISTS plane1.worktrees (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  repo_id TEXT NOT NULL REFERENCES plane1.repos(id) ON DELETE RESTRICT,
  worktree_path TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  head_sha TEXT,
  is_main_worktree BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'active',
  dirty_count INTEGER NOT NULL DEFAULT 0,
  ahead_count INTEGER NOT NULL DEFAULT 0,
  behind_count INTEGER NOT NULL DEFAULT 0,
  assigned_worker_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  removed_at TIMESTAMPTZ,
  CONSTRAINT plane1_worktrees_id_nonempty_chk CHECK (length(trim(id)) > 0),
  CONSTRAINT plane1_worktrees_path_nonempty_chk CHECK (length(trim(worktree_path)) > 0),
  CONSTRAINT plane1_worktrees_branch_nonempty_chk CHECK (length(trim(branch_name)) > 0),
  CONSTRAINT plane1_worktrees_base_ref_nonempty_chk CHECK (length(trim(base_ref)) > 0),
  CONSTRAINT plane1_worktrees_status_chk CHECK (status IN ('active', 'pruned', 'removed')),
  CONSTRAINT plane1_worktrees_counts_nonneg_chk CHECK (
    dirty_count >= 0 AND ahead_count >= 0 AND behind_count >= 0
  ),
  -- Non-main writable child worktrees are never allowed on protected main/master branches
  CONSTRAINT plane1_worktrees_no_protected_child_chk CHECK (
    is_main_worktree = TRUE OR lower(branch_name) NOT IN ('main', 'master')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS plane1_worktrees_tenant_path_uidx
  ON plane1.worktrees (tenant_id, worktree_path);
CREATE INDEX IF NOT EXISTS plane1_worktrees_repo_status_idx
  ON plane1.worktrees (tenant_id, repo_id, status);
CREATE INDEX IF NOT EXISTS plane1_worktrees_repo_branch_idx
  ON plane1.worktrees (tenant_id, repo_id, branch_name);

-- 3. Line-Level Diff Review Comments (`plane1.diff_comments`)
CREATE TABLE IF NOT EXISTS plane1.diff_comments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  worktree_id TEXT NOT NULL REFERENCES plane1.worktrees(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  side TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  end_line_number INTEGER,
  body TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'suggestion',
  status TEXT NOT NULL DEFAULT 'open',
  author_id TEXT NOT NULL,
  code_snippet TEXT,
  diff_hunk_header TEXT,
  dispatch_batch_id TEXT,
  dispatched_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_diff_comments_id_nonempty_chk CHECK (length(trim(id)) > 0),
  CONSTRAINT plane1_diff_comments_file_path_nonempty_chk CHECK (length(trim(file_path)) > 0),
  CONSTRAINT plane1_diff_comments_body_nonempty_chk CHECK (length(trim(body)) > 0),
  CONSTRAINT plane1_diff_comments_author_nonempty_chk CHECK (length(trim(author_id)) > 0),
  CONSTRAINT plane1_diff_comments_side_chk CHECK (side IN ('old', 'new')),
  CONSTRAINT plane1_diff_comments_line_positive_chk CHECK (
    line_number >= 1 AND (end_line_number IS NULL OR end_line_number >= line_number)
  ),
  CONSTRAINT plane1_diff_comments_severity_chk CHECK (
    severity IN ('blocker', 'major', 'minor', 'suggestion', 'nit')
  ),
  CONSTRAINT plane1_diff_comments_status_chk CHECK (
    status IN ('open', 'dispatched', 'resolved')
  )
);

CREATE INDEX IF NOT EXISTS plane1_diff_comments_worktree_status_idx
  ON plane1.diff_comments (tenant_id, worktree_id, status);
CREATE INDEX IF NOT EXISTS plane1_diff_comments_file_line_idx
  ON plane1.diff_comments (tenant_id, worktree_id, file_path, side, line_number);
CREATE INDEX IF NOT EXISTS plane1_diff_comments_batch_idx
  ON plane1.diff_comments (tenant_id, dispatch_batch_id)
  WHERE dispatch_batch_id IS NOT NULL;

-- 4. GitHub PR & CI Checks Links (`plane1.pr_links`)
CREATE TABLE IF NOT EXISTS plane1.pr_links (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  repo_id TEXT NOT NULL REFERENCES plane1.repos(id) ON DELETE RESTRICT,
  worktree_id TEXT REFERENCES plane1.worktrees(id) ON DELETE SET NULL,
  pr_number INTEGER NOT NULL,
  pr_url TEXT NOT NULL,
  title TEXT NOT NULL,
  head_branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'OPEN',
  is_draft BOOLEAN NOT NULL DEFAULT FALSE,
  mergeable TEXT NOT NULL DEFAULT 'UNKNOWN',
  merge_state_status TEXT NOT NULL DEFAULT 'UNKNOWN',
  review_decision TEXT,
  checks_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  auto_merge_blocked BOOLEAN NOT NULL DEFAULT TRUE,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT plane1_pr_links_id_nonempty_chk CHECK (length(trim(id)) > 0),
  CONSTRAINT plane1_pr_links_number_positive_chk CHECK (pr_number >= 1),
  CONSTRAINT plane1_pr_links_url_nonempty_chk CHECK (length(trim(pr_url)) > 0),
  CONSTRAINT plane1_pr_links_title_nonempty_chk CHECK (length(trim(title)) > 0),
  CONSTRAINT plane1_pr_links_state_chk CHECK (state IN ('OPEN', 'CLOSED', 'MERGED')),
  CONSTRAINT plane1_pr_links_mergeable_chk CHECK (
    mergeable IN ('MERGEABLE', 'CONFLICTING', 'UNKNOWN')
  ),
  CONSTRAINT plane1_pr_links_head_not_base_chk CHECK (head_branch <> base_branch),
  -- Safety invariant: automated PR merging is permanently blocked at schema level
  CONSTRAINT plane1_pr_links_auto_merge_blocked_chk CHECK (auto_merge_blocked = TRUE)
);

CREATE UNIQUE INDEX IF NOT EXISTS plane1_pr_links_tenant_repo_pr_uidx
  ON plane1.pr_links (tenant_id, repo_id, pr_number);
CREATE INDEX IF NOT EXISTS plane1_pr_links_worktree_idx
  ON plane1.pr_links (tenant_id, worktree_id)
  WHERE worktree_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS plane1_pr_links_repo_state_idx
  ON plane1.pr_links (tenant_id, repo_id, state);

COMMIT;
