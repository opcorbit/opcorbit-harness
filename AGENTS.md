# AGENTS.md — `zanehu-ai/opcorbit-harness`

> **Role**: Concise navigation map & non-negotiable invariants for all coding agents (`Antigravity` / `Codex` / `Claude` / `Grok` / `Orca`). Detailed specs live in `docs/` (`Progressive Disclosure` — read `docs/index.md` and `docs/M0-SPEC.md` before designing or editing).

- [90-Day Bets](BETS.md) · [Engineering OS](docs/engineering-os/README.md) — 公开赌注、三通道分流、七项门禁与验收回执（`docs/engineering-os/`、模板 `work/_templates/`）。

## 1. Product, Stack & Toolchain Baseline (Locked 2026-12-27 · F0 Freeze)
- **Product**: `OpcOrbit` (`opcorbit-harness`) — domestic China SME AI Harness (`v0.11` 102 mainnet US × `v1.10 RC8 bf35166e` + Round 2 Patch-1/Patch-2 + 6 P2s + UI/UX V6 Quiet v4).
- **Stack**: **Full-Stack TypeScript Flat Repository** (`Next.js 16` + `React 19` + `Zod 4` + `Drizzle ORM 0.45` + `PostgreSQL 18` + `Vercel AI SDK 7 ToolLoopAgent` + `Vitest` + `Playwright`). All web/backend roles stay strictly within the 41+1 flat directories; `apps/desktop` (Tauri 2 Mac App) and `apps/mobile` (React Native + Expo Router iOS App) are reserved exclusively for the native client lanes (`W2-M1`, `W2-M2`), while `packages/` is reserved strictly for physically isolated `packages/plane1-*` modules (`R4-01` guarded) and any non-`plane1-*` legacy `packages/` directories remain permanently forbidden.
- **Toolchain Lock**: **`Node 24` (`>=24.0.0 <25.0.0`) + `pnpm@10.33.3`**. NEVER invoke `pnpm 9` to generate or mutate `pnpm-lock.yaml`.
- **Canonical Multi-Machine Path Convention**: Multi-host deployments (`macos-host`, `secondary-macos-host`, `linux-gpu-host`, `local-workstation`) standardize canonical repository coordinates under `~/workspace/zanehu-ai/opcorbit-harness` (isolated worktrees branch from this repo).
- **Hard Architectural Boundaries**:
  - **No M1 Rust Core here**: Do NOT introduce Rust crates into M1 of this repository. Native high-performance / Rust executor research lives separately in `bloodharness/blood-harness`; this repo preserves only a versioned `Executor.run` contract boundary (`contracts/executor-ipc.ts`) as a future option.
  - **Out-of-Event-Loop Revocation Control Plane (`C01` + Patch-1)**: `P-ctrl` (`src/control-plane/`) owns revocation/kill-switch HTTP ingress (`/control/v1/revoke` over isolated loopback port or Unix socket routed directly by reverse proxy, bypassing main `/api/v1`), dedicated short-tx PG pool (`opcorbit_ctrl` with `lock_timeout`), append-only `control_epochs`, partitioned `SharedArrayBuffer`/`Atomics`, heartbeat expiry `fail-closed`, and independent control fd.
  - **BYOS Internal Self-Use First Mode (2026-12-27 Maintainer Mandate)**: Phase 1 permits internal self-use execution via official local Antigravity (`agy`) / Codex subscription clients (`executionMode: 'byos_internal_self_use'`) ONLY with mandatory explicit UI banner and audit field `内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）`. Formal `byok` and `n1x_vllm` channels MUST remain 100% intact with raw provider ticket capture and zero degradation.
  - **Domestic SME Isolation**: Never reference, read, or cross-link unrelated external commercial domains, external-legacy-repo production environments, legacy `workspace-root` directories, or `cloud-region-host` legacy subdomains.

## 2. Role `I` Single-Writer Rule & 41+1 Zero-Overlap Archer Ownership
- **Role `I` (Integration Steward · Single Writer)** exclusively owns:
  - Root configs & locks: `package.json`, `pnpm-lock.yaml`, `tsconfig.json`, `next.config.ts`, `drizzle.config.ts`, `vitest.config.ts`, `playwright.config.ts`, `.env.example`, `app/layout.tsx`, `AGENTS.md`, `DESIGN.md`, `scripts/init.sh`
  - Shared frozen contracts & migrations: `contracts/`, `db/migrations/`, `tests/contracts/`, `tests/e2e/helpers/`
  - Authoritative registry & specs: `docs/index.md`, `docs/ARCHITECTURE.md`, `docs/M0-SPEC.md`, `docs/PLANS.md`, `docs/feature-list.json`, `docs/ui-v6-open-interactions.md`
  - Domain/UI roles MUST NEVER edit `contracts/`, `db/migrations/`, `package.json`, or `pnpm-lock.yaml`; submit contract/migration change requests to Role `I` via the serial Merge Queue.
- **41+1 Workbench Roles (100% Disjoint Directory Prefixes)**:

| Role | Scope | Exclusive Write Paths |
| --- | --- | --- |
| `J` | Local Environment & PG 18 Setup | `scripts/local/`, `docs/setup/` |
| `A` | Schema & Storage Layer | `db/schema/`, `db/pools.ts`, `src/storage/` |
| `P` | Policy & Intersection Auth | `src/policy/` |
| `P-ctrl` | Out-of-Loop Revocation Control Plane (`+1`) | `src/control-plane/` |
| `B1` | Atomic Business Commands | `src/commands/` |
| `B2` | Lease / Epoch Dispatch | `src/dispatch/` |
| `B3` | OS-Sandboxed Low-Priv Worker | `src/worker/` |
| `O` | S1 Single-Active Work Graph | `src/orchestration/` |
| `U` | HTTP `/api/v1` & SSE Projections | `app/api/v1/`, `src/http/`, `tests/http/` |
| `K1` | Formal BYOK Raw-Capture Egress | `src/ai/provider-api/` |
| `K2` | Metering, Reservation & `manual_closed` | `src/ai/metering/` |
| `V` | N1X Private vLLM Inference | `src/ai/vllm/`, `tests/device/` |
| `S` | BYOS Common Delegation & Safety | `src/delegation/common/` |
| `G` | BYOS `agy` Adapter | `src/delegation/agy/` |
| `C` | BYOS `Codex` Adapter | `src/delegation/codex/` |
| `T` | Bot Lifecycle & Revisions | `src/domain/agents/` |
| `Y` | Multi-Turn Chat & R0 Handoffs | `src/domain/conversations/` |
| `D3` | 03 Opportunity Verification & L0 SQL | `src/domain/opportunity/` |
| `L` | 03→04 Digest-Bound Releases & SME SoD | `src/domain/releases/` |
| `D4` | 04 Brand One-Pager Rendering | `src/domain/marketing/` |
| `F` | Immutable Artifact Vault & Digest Auth | `src/artifacts/` |
| `K3` | Source Mirrors & Reconciliation | `src/domain/reconciliation/` |
| `Z1` | Synthetic Daily Morning/Evening Checks | `src/domain/daily/` |
| `Z2` | Incident Deduplication & Lifecycle | `src/domain/incidents/` |
| `X1` | Quiet v4 Theme & Harness Components | `src/ui/theme/`, `src/ui/harness/` |
| `X2` | Same-Origin Client Runtime & Cache Guard | `src/client-runtime/` |
| `X3` | V6 4-Pane/Mobile Shell & Auth | `app/(workspace)/`, `app/(auth)/`, `features/shell/` |
| `X4` | Today Workspace Feature | `features/today/` |
| `X5` | 03 Opportunity & Evidence UI | `features/opportunity/` |
| `X6` | Primary Assignment / Chat UI | `features/assignment/` |
| `X7` | 04 Deliverables & Reopen Verification UI | `features/deliverables/` |
| `X8` | Administration & Bot Management UI | `features/administration/` |
| `X9` | Workboard & Blind Review UI | `features/workboard/` |
| `X10` | Usage & Metering Ledger UI | `features/usage/` |
| `X11` | Inbox Projection UI | `features/inbox/` |
| `E1` | Synthetic Fixtures & Promptfoo Runner | `fixtures/v1/`, `eval/runner/` |
| `E2` | Offline `x-eval` & RC8 Statistical Engine | `eval/scoring/` |
| `Q1` | Multi-Tenant / OS Sandbox Isolation Tests | `tests/isolation/` |
| `Q2` | Fault Injection & C01 Stall Tests | `tests/faults/` |
| `H` | Isolated Recovery & `recoveryId` Tests | `tests/recovery/` |
| `W` | Playwright Web E2E Acceptance | `tests/e2e/web/` |
| `W2` | Dual-Device Mac/iPhone Acceptance | `tests/e2e/devices/` |

- **Native Client Lanes (Reserved Outside 41+1 Flat Web/Backend Dirs)**: `W2-M1` (`apps/desktop/`, Tauri 2 Mac App) and `W2-M2` (`apps/mobile/`, React Native + Expo Router iOS App). All web/backend roles MUST remain in the 41+1 flat directories above.
- **Optional Pilot Roles (Out of Mainnet)**: `OG` (`experiments/gateway/`), `OP` (`experiments/occ-read/`).
- **Read-Only Non-Author Reviewers (Zero Write Paths)**: `RV1` (Business & Dual-Device), `RV2` (Auth, Recovery & Metering), `RV3` (Engineering, Dependencies & Release).

## 3. Quick Commands (Node 24 + `pnpm@10.33.3`)
- Bootstrap & smoke check: `bash scripts/init.sh`
- Docs & 102-US registry check: `pnpm run check:docs`
- Engineering OS mechanical gate: `pnpm run check:engineering-os`
- Typecheck: `pnpm run typecheck`
- Contract & integrity unit tests: `pnpm run test:contracts`
- Production Next.js build: `pnpm run build`
- Secret scan (mandatory before push): `gitleaks detect --source . --redact`

## 4. Non-Negotiable Safety Guardrails
1. **Worktree-Only Development**: Never commit directly to `main`; use isolated Orca Git worktrees (`1 task = 1 branch = 1 PR`).
2. **Zero Secrets or PII in Git**: Never commit `.env*` (except `.env.example`), tokens, keys, real customer emails, or screenshots.
3. **Deterministic Verification Before Claiming Done**: Every PR must pass `typecheck` + automated tests + `check:docs` + `gitleaks` (`0 leaks`); never flip `docs/feature-list.json` statuses without reproduced evidence.
4. **Strict Symlink Preservation**: Keep `CLAUDE.md -> AGENTS.md` intact at repository root.
