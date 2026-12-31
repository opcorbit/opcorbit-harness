# Contributing to OpcOrbit Harness

All contributions are licensed under the [Apache License 2.0](LICENSE). Read [AGENTS.md](AGENTS.md) and [docs/engineering-os.md](docs/engineering-os.md) before editing.

## 1. Environment & Toolchain

- **Node.js**: `24.x` (`>=24.0.0 <25.0.0`) · **pnpm**: `10.33.3` (never mutate `pnpm-lock.yaml` with `pnpm 9`).
- **Optional**: PostgreSQL 18 (`scram-sha-256`, see [docs/setup/macos-local-setup.md](docs/setup/macos-local-setup.md)), stable Rust for `apps/desktop/src-tauri/`, and `gitleaks` for pre-push secret scanning.
- Install dependencies with `pnpm install --frozen-lockfile` (and `pnpm --dir apps/desktop install --frozen-lockfile` when touching Desktop).

## 2. Branching & Architecture Boundaries

- **Worktree-Only**: Never commit directly to `main`; use one isolated branch/worktree per PR (`1 task = 1 branch = 1 PR`).
- **UI Baseline**: Keep all UI work aligned with the sole **`WB1230`** baseline (`app/cockpit/` + `features/*/wb30/`).
- **Dual-Plane Isolation**: Keep Plane 1 (`app/cockpit/`, `features/*/wb30/`, `packages/plane1-*`, `apps/desktop/`) strictly isolated from Plane 2 commercial code (`app/(auth,workspace,api/v1)/`, `src/`, `db/`, `contracts/`). Do not modify frozen `wb30/core/*` or `apps/mobile/`.
- **Symlink Integrity**: Keep root `CLAUDE.md -> AGENTS.md` as a symbolic link.

## 3. Mandatory Verification Gates (Mirrors [.github/workflows/ci.yml](.github/workflows/ci.yml))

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
pnpm run check:secrets
```

## 4. Zero-Secrets & Sanitization Policy

- Never commit `.env` files (only `.env.example`), API keys, Bearer tokens, private certificates, personal emails, local user paths, private LAN/Tailscale IPs, or personal screenshots.
- Keep unit and contract tests offline-capable and deterministic using synthetic fixtures (`fixtures/v1/`) and loopback/RFC 5737 addresses.
