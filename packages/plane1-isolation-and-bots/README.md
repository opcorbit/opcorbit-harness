# `@opcorbit/plane1-isolation-and-bots`

Isolated Plane 1 foundation package delivering:

1. **`R4-01` Plane 1 vs Plane 2 Compile-Time Physical Isolation Gate** (`src/isolation/`, `src/cli/verify-plane-isolation.ts`)
   - AST-based TypeScript/JavaScript import scanner (`import`, `export from`, `require`, `require.resolve`, dynamic `import()`, `import = require()`, `import()` type nodes, triple-slash references) plus `package.json` dependency & manifest scanning and transitive import graph tracing.
   - Fails closed with non-zero exit code and exact `file:line -> forbiddenImport` diagnostics whenever Plane 2 commercial code references `packages/plane1-*`, `@opcorbit/plane1-*`, local BYOS CLI drivers (`agy`/`codex`/`grok`), personal quota collectors, Browser Ops, or developer Worktree views.

2. **Isolated PostgreSQL 18 Schema Migration (`sql/001_plane1_bots_orchestration.sql`)**
   - Dedicated `plane1` schema completely decoupled from Plane 2 `public` tables:
     - `plane1.bots`
     - `plane1.orchestration_runs`
     - `plane1.orchestration_tasks`
     - `plane1.orchestration_dispatches`
     - `plane1.bot_mailbox`
     - `plane1.decision_cards`
     - `plane1.session_messages` (with `to_tsvector('simple', ...)` GIN index)

3. **5-Role Persistent Bot Workspace Loader (`src/bots/`)**
   - Declarative loader for `SOUL.md`, `MEMORY.md`, `memory/*.md`, `skills/*/SKILL.md`, and `bot.config.json` with SHA-256 digests, strict path-traversal & symlink containment, sensitive-content scanning, and 5 sanitized templates (`cos`, `researcher`, `intake`, `engineer`, `release`).

4. **Async Orchestration Engine, `Needs you` Decision Cards & Cross-Session Search (`src/orchestration/`, `src/decisions/`, `src/search/`)**
   - Parallel dispatch tracking, DAG dependency advancement, isolated blind-review `dossierSha8` lock enforcement, and idempotent cross-bot mailbox wake semantics.
   - Strict separation between `markRead` and `submitDecision` with optimistic locking (`version`), `policyEpoch` revocation enforcement, high-risk double confirmation, and server receipt issuance.
   - Dual PG18 parameterized SQL query builder + in-memory cross-session search service with full tool-trace, screenshot, and revocation timeline reconstruction.

## Standalone Verification Commands

```bash
pnpm --dir packages/plane1-isolation-and-bots run typecheck
pnpm --dir packages/plane1-isolation-and-bots run test
npx tsx packages/plane1-isolation-and-bots/src/cli/verify-plane-isolation.ts --root . --scan <plane2-dir>
```
