# `@opcorbit/plane1-git-worktree` (`R1-06`)

Isolated Plane 1 package providing multi-repository registration, Git worktree lifecycle management, structured Unified Diff line-level review & Worker fix-prompt packaging, and guarded GitHub CLI (`gh`) PR / CI checks integration for OpcOrbit Web and Desktop.

## Modules

- **`sql/001_plane1_git_worktree.sql`**: Idempotent PostgreSQL 18 DDL in the dedicated `plane1` schema (`plane1.repos`, `plane1.worktrees`, `plane1.diff_comments`, `plane1.pr_links`).
- **`RepoRegistry`** (`src/repo-registry.ts`): Canonicalizes repository roots, rejects escaping symlinks and symlinked `.git` entries, and verifies genuine primary `.git` repositories.
- **`WorktreeManager`** (`src/worktree-manager.ts`): Wraps real `git` commands exclusively via `execFile` argv arrays (zero shell interpolation). Blocks writable worktrees on `main`/`master`, computes dirty counts & ahead/behind divergence, blocks accidental removal of dirty worktrees unless `force: true`, and supports branch cleanup and pruning.
- **`DiffReviewEngine`** & **`diff-parser`** (`src/diff-review-engine.ts`, `src/diff-parser.ts`): Parses `git diff --unified=3` and untracked file previews into `DiffFile[] -> DiffHunk[] -> DiffLine[]` with Shiki language IDs, manages `InlineDiffComment` anchors (`filePath + side + lineNumber`), and builds structured `WorkerFixPromptPackage` payloads with `open -> dispatched -> resolved` state transitions.
- **`GhPrService`** (`src/gh-pr-service.ts`): Wraps `execFile('gh', ...)` for `createPr`, `getPrStatus`, `listPrChecks`, and `getPrMergeability`. Blocks PR creation from protected branches or branches tracking protected upstreams, distinguishes `gh` unauthenticated errors with actionable guidance, and forbids automated PR merging by default (requiring explicit opt-in and a verified human confirmation token for manual merges).

## Commands

Run from `packages/plane1-git-worktree` (Node 24):

```bash
pnpm run typecheck
pnpm run test
```
