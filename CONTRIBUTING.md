# Contributing to OpcOrbit Harness (`CONTRIBUTING.md`)

Thank you for your interest in contributing to **OpcOrbit Harness**. All contributions are licensed under the [Apache License 2.0](./LICENSE).

## 1. Environment & Toolchain Requirements

- **Node.js**: `24.x` (`>=24.0.0 <25.0.0`)
- **Package Manager**: `pnpm@10.33.3` (NEVER use `pnpm 9` to generate or mutate `pnpm-lock.yaml`)
- **PostgreSQL** (optional for live-DB test runs): `PostgreSQL 18` hardened with `scram-sha-256` (see [docs/setup/macos-local-setup.md](./docs/setup/macos-local-setup.md))
- **Rust / Cargo** (optional for `apps/desktop/src-tauri/` changes): stable Rust toolchain
- **Secret Scanner**: `gitleaks` (required before pushing)

Install workspace dependencies:
```bash
pnpm install --frozen-lockfile
pnpm --dir apps/desktop install --frozen-lockfile
pnpm --dir apps/mobile install --frozen-lockfile
```

## 2. Branching & Architecture Conventions

1. **Isolated Branches / Worktrees Only**: Never commit directly to `main`. Use one feature branch per pull request (`1 task = 1 branch = 1 PR`).
2. **Read Specs Before Editing**: Start with [AGENTS.md](./AGENTS.md), [docs/index.md](./docs/index.md), and [docs/M0-SPEC.md](./docs/M0-SPEC.md).
3. **Respect Directory Boundaries**: Keep web/backend changes inside the flat repository layout (`contracts/`, `db/`, `app/`, `src/`, `features/`, `eval/`, `tests/`); reserve `apps/desktop/` for Tauri 2 and `apps/mobile/` for React Native / Expo Router. Do not introduce Rust crates into the core TS harness outside `apps/desktop/src-tauri/`.
4. **Preserve Symlinks**: Keep the root symlink `CLAUDE.md -> AGENTS.md` intact.

## 3. Mandatory Verification Gates

Every pull request MUST pass all applicable local gates with `0` errors and `0` failures before review:

```bash
# 1. Documentation & 164-story registry integrity
pnpm run check:docs

# 2. TypeScript typecheck across all 3 workspaces
pnpm run typecheck
pnpm --dir apps/desktop exec tsc --noEmit
pnpm --dir apps/mobile exec tsc --noEmit

# 3. Automated test suites
pnpm run test
pnpm --dir apps/desktop run test
pnpm --dir apps/mobile run test

# Optional: Rust desktop security tests (if modifying apps/desktop/src-tauri)
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml

# 4. Production Next.js build
pnpm run build

# 5. Mandatory zero-secret scan
gitleaks detect --source . --redact
```

## 4. Zero-Secrets & Sanitization Policy

Contributors MUST ensure commits and pull requests contain **zero** sensitive artifacts:
- Never commit `.env` files (only `.env.example`), API keys, Bearer tokens, private certificates, or database credentials.
- Never commit personal emails, real customer data, personal machine hostnames, local user home paths, private LAN/Tailscale IP literals, or UI screenshots containing personal context.
- Use synthetic fixtures (`fixtures/v1/`), RFC 5737 documentation IPs (`198.51.100.x`, `203.0.113.x`), or loopback (`127.0.0.1`) in tests and documentation.
- Do not invoke live paid LLM APIs in unit tests; keep unit and contract tests deterministic and offline-capable.

## 5. License & Attribution

By submitting a pull request, you agree that your contribution will be licensed under the **Apache License, Version 2.0** as stated in [LICENSE](./LICENSE).
