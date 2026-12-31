# AGENTS.md — `zanehu-ai/opcorbit-harness`

> Coding-agent navigation map & non-negotiable invariants. Code & mechanical gates are the source of truth ("Code is Memory").
> Links: [90-Day Bets](BETS.md) · [Engineering OS](docs/engineering-os.md) · [macOS Setup](docs/setup/macos-local-setup.md) · [CI Workflow](.github/workflows/ci.yml)

## 1. Unique UI Baseline & Toolchain Lock

- **Unique UI Baseline (`WB1230`)**: **`WB1230`** (`app/cockpit/` + `features/*/wb30/`) is the **sole authoritative UI baseline**. Single-source design tokens live in [`contracts/design-tokens.ts`](contracts/design-tokens.ts) and generate `src/ui/theme/tokens.css` (`pnpm run generate:design-tokens -- --check`). Never reintroduce retired UI prototypes, legacy navigation slots, or handwritten token drift.
- **Stack & Toolchain Lock**: Full-Stack TypeScript (`Next.js 16` + `React 19` + `Zod 4` + `Drizzle ORM 0.45` + `PostgreSQL 18` + `Vercel AI SDK 7` + `Vitest` + `Playwright`) + `Tauri 2` Mac App (`apps/desktop/`). Strictly **`Node 24` (`>=24.0.0 <25.0.0`) + `pnpm@10.33.3`**; never run `pnpm 9` against `pnpm-lock.yaml`.
- **Hard Architectural Boundaries**:
  - No M1 Rust core inside the TS harness (keep Rust strictly in `apps/desktop/src-tauri/`; reserve `contracts/executor-ipc.ts` as IPC boundary).
  - Out-of-event-loop revocation control plane (`src/control-plane/`): dedicated `/control/v1/revoke` ingress, `opcorbit_ctrl` pool, append-only `control_epochs`, `SharedArrayBuffer`/`Atomics`, heartbeat `fail-closed`.
  - BYOS self-use banner: `byos_internal_self_use` MUST display and log verbatim `INTERNAL_SELF_USE_NOTICE` from [`contracts/identity.ts`](contracts/identity.ts) with `externalCustomerDeliveryBlocked: true`; formal `byok` and `n1x_vllm` channels stay intact.

## 2. Dual-Plane Directory Boundaries

| Plane / Zone | Directories | Protection / Ownership |
| --- | --- | --- |
| **Plane 1 (Self-Use Workbench)** | `app/cockpit/`, `features/*/wb30/`, `packages/plane1-*`, `apps/desktop/` | Isolated from commercial builds; `packages/` allows ONLY `packages/plane1-*`. |
| **Plane 2 (Commercial Harness)** | `app/(auth)/`, `app/(workspace)/`, `app/api/v1/`, `src/`, `db/`, `contracts/`, `eval/` | Protected by `pnpm run verify:commercial-isolation` & `typecheck:commercial` (zero Plane 1 imports). |
| **Frozen / Read-Only Zones** | `packages/plane1-cockpit-runtime/{src,tests}/wb30/core/*`, `apps/mobile/` | `wb30/core/*` guarded by SHA-256 freeze test; `apps/mobile/` frozen. |
| **Shared Config & Gates** | `package.json`, `pnpm-lock.yaml`, `contracts/`, `db/migrations/`, `.github/workflows/ci.yml`, `AGENTS.md` | Single-writer serial merge queue (Role `I` coordination). |

## 3. Local Verification Commands (Mirrors `.github/workflows/ci.yml`)

```bash
pnpm run check:docs
pnpm run check:engineering-os
node --test tests/engineering-os/check-engineering-os.test.mjs
pnpm run verify:commercial-isolation
pnpm run verify:desktop-boundary
pnpm run typecheck && pnpm run typecheck:commercial
pnpm run test:contracts && pnpm test
pnpm --filter '@opcorbit/plane1-*' --workspace-concurrency=1 run test
pnpm --filter '@opcorbit/plane1-*' --workspace-concurrency=1 run typecheck
pnpm run test:time-travel
pnpm exec vitest run tests/contracts/wb30-core-freeze-guard.test.ts
pnpm run check:secrets
```

## 4. Non-Negotiable Red Lines

1. **Zero Mock / Fake-Pass Bypasses**: Never pass off mocks, stubs, or unexecuted suites as real service or device proof; report `PASS` / `FAIL` / `SKIP` truthfully.
2. **Immutable Judge Assertions**: Never weaken or delete security invariants, freeze guards (`wb30/core/*`), clock-determinism checks, or contract tests to force green CI.
3. **Code is Memory & Symlink Integrity**: Encode recurring bugs and invariants as runnable tests/gates, keep `AGENTS.md <= 80` lines with zero dead links, and preserve `CLAUDE.md -> AGENTS.md` as a true symlink.
4. **Isolated Worktree & Zero Secrets**: Never commit to `main` (`1 task = 1 branch = 1 PR`); `gitleaks` MUST report `0` leaks (zero `.env`, tokens, PII, local machine paths, or private external identifiers).
