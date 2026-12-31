# Architecture Baseline — `OpcOrbit` (`opcorbit-harness`)

## 1. Locked Baseline (2026-12-27 · F0 Freeze)
- **Primary Spec**: `docs/architecture/v1.10-rc8/OpcOrbit-Harness-Architecture-v1.10-RC8.html` (`sha8: bf35166e`)
- **Companion Tables**:
  - `docs/architecture/v1.10-rc8/OpcOrbit-Harness-Review-Trace-v1.10-RC8.csv` (`sha8: 77cf9a08`)
  - `docs/architecture/v1.10-rc8/OpcOrbit-Harness-50x-Scorecard-v1.10-RC8.csv` (`sha8: 80b42247`)
  - `docs/architecture/v1.10-rc8/OpcOrbit-Harness-Reuse-v1.10-RC8.csv` (`sha8: e74622a7`)
- **Round 2 Re-Audit Verdict**: Non-author dual-family blind re-audit (`Anthropic Claude Opus 5.5 high` 85% + `xAI Grok 4.7 xhigh add-only` 86%) returned **`PASS WITH MINOR PATCHES` (0 P0 / 2 cross-seat patches / 6 P2 items)**. Both patches and all 6 P2 items are folded into F0 contracts and `docs/M0-SPEC.md`.

## 2. Key Stack & Topology Decisions
1. **Single-Stack Full-Stack TypeScript (`Node 24` + `pnpm@10.33.3`)**: Flat zero-overlap layout replacing initial empty `apps/` and `packages/` shells. Uses Next.js 16 App Router, React 19, Zod 4, Drizzle ORM 0.45, PostgreSQL 18 (`scram-sha-256`), Vercel AI SDK 7 (`ToolLoopAgent`), Vitest, and Playwright.
2. **No M1 Rust Core**: Native high-performance / Rust executor research stays strictly separated in `bloodharness/blood-harness`. `opcorbit-harness` preserves only the versioned `Executor.run` IPC contract (`contracts/executor-ipc.ts`) for future opt-in evaluation (`R02`).
3. **Out-of-Event-Loop Revocation Control Plane (`P-ctrl` · `C01` + Patch-1)**:
   - Revocation HTTP ingress (`/control/v1/revoke`) runs in a dedicated `worker_threads` or light control process (`src/control-plane/`) listening on an isolated loopback port or Unix socket routed directly by reverse proxy — NEVER queued behind main event-loop `/api/v1`.
   - Uses a dedicated short-transaction PostgreSQL pool (`opcorbit_ctrl` in `db/pools.ts` with `lock_timeout` & `statement_timeout`), append-only `control_epochs` table, partitioned `SharedArrayBuffer`/`Atomics` slots per `(tenant, opportunity)`, heartbeat expiry `fail-closed`, lowest egress write-layer synchronous `Atomics.load`, and an independent control fd.
4. **BYOS Internal Self-Use First Mode (2026-12-27 Maintainer Mandate)**:
   - Product Phase 1 permits `executionMode: 'byos_internal_self_use'` (operator's local official Antigravity `agy` / Codex subscription clients) for internal self-use across the 102 mainnet US, bounded by mandatory UI banner & audit field `内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）`.
   - Formal `byok` (enterprise API) and `n1x_vllm` (private vLLM) channels remain 100% intact with raw provider capture and immutable one-time tickets (`G02`).
5. **Canonical Multi-Host Coordinates**:
   - Standard path across deployment hosts (`macos-host`, `secondary-macos-host`, `linux-gpu-host`, `local-workstation`): **`~/workspace/zanehu-ai/opcorbit-harness`**.
   - Physical placement: `macos-host` (primary coding + PG 18), `secondary-macos-host` (eval/isolation/faults/Playwright + light auxiliary coding), `linux-gpu-host` (vLLM inference + Linux/Win OS sandbox verification + `$0` cloud-quota statistical batch runs), `local-workstation` (Role `I` coordination, non-author `RV1–3` reviews, Mac/iPhone `W2` real-device acceptance).

## 3. Role `I` Single-Writer Rule & 41+1 Zero-Overlap Ownership Matrix

### Role `I` (Integration Steward · Single Writer)
Exclusively owns root config/lock files (`package.json`, `pnpm-lock.yaml`, `tsconfig.json`, `next.config.ts`, `drizzle.config.ts`, `vitest.config.ts`, `playwright.config.ts`, `.env.example`, `app/layout.tsx`, `AGENTS.md`, `DESIGN.md`, `scripts/init.sh`), frozen shared contracts (`contracts/`), SQL migrations (`db/migrations/`), contract integrity tests (`tests/contracts/`), and core system-of-record docs (`docs/index.md`, `docs/ARCHITECTURE.md`, `docs/M0-SPEC.md`, `docs/PLANS.md`, `docs/feature-list.json`, `docs/ui-v6-open-interactions.md`).

> During F0 freeze, Role `I` seeds the baseline frozen files inside `db/schema/`, `db/pools.ts`, `fixtures/v1/`, `src/ui/`, `src/client-runtime/`, `app/(auth)/`, `app/(workspace)/`, and `features/shell/`. Post-F0, each role holds exclusive write ownership of its directory prefix below.

### 41+1 Workbench Roles (100% Disjoint Directory Prefixes)

| # | Role | Responsibility | Exclusive Directory Prefixes |
| --- | --- | --- | --- |
| 1 | `J` | Environment, Ports & PG 18 Setup | `scripts/local/`, `docs/setup/` |
| 2 | `A` | Drizzle Schema, Pools & Storage | `db/schema/`, `db/pools.ts`, `src/storage/` |
| 3 | `P` | Auth, Intersection Policy & SoD | `src/policy/` |
| 4 | `P-ctrl` | Out-of-Loop Revocation Control Plane (`+1`) | `src/control-plane/` |
| 5 | `B1` | Atomic Business Commands & Idempotency | `src/commands/` |
| 6 | `B2` | Dispatch, Leases & Epoch Fencing | `src/dispatch/` |
| 7 | `B3` | Per-Run OS-Sandboxed Worker (`ToolLoopAgent`) | `src/worker/` |
| 8 | `O` | S1 Single-Active Work Graph (Max 8 Nodes) | `src/orchestration/` |
| 9 | `U` | `/api/v1` HTTP & SSE Projection Layer | `app/api/v1/`, `src/http/`, `tests/http/` |
| 10 | `K1` | Formal BYOK Raw-Capture Egress & Tickets | `src/ai/provider-api/` |
| 11 | `K2` | Metering, Reservations & `manual_closed` | `src/ai/metering/` |
| 12 | `S` | BYOS Common Protocol & Self-Use Guardrails | `src/delegation/common/` |
| 13 | `G` | BYOS `agy` Adapter | `src/delegation/agy/` |
| 14 | `C` | BYOS `Codex` Adapter | `src/delegation/codex/` |
| 15 | `V` | N1X Private vLLM Inference & Offline Proof | `src/ai/vllm/`, `tests/device/` |
| 16 | `T` | Bot Lifecycle, Templates & Revisions | `src/domain/agents/` |
| 17 | `Y` | Multi-Turn Chat & `R0` Dual-Target Handoffs | `src/domain/conversations/` |
| 18 | `D3` | 03 Opportunity Verification & L0 SQL Fast-Path | `src/domain/opportunity/` |
| 19 | `L` | 03→04 Digest-Bound Releases & Invalidation | `src/domain/releases/` |
| 20 | `D4` | 04 Controlled Brand One-Pager Rendering | `src/domain/marketing/` |
| 21 | `F` | Immutable Artifact Store & Digest Re-Auth | `src/artifacts/` |
| 22 | `X1` | Quiet v4 Theme Tokens & Harness Primitives | `src/ui/theme/`, `src/ui/harness/` |
| 23 | `X2` | Same-Origin Client Runtime & Revocation Wipe | `src/client-runtime/` |
| 24 | `X3` | V6 4-Pane / Mobile Shell & Auth Routes | `app/(workspace)/`, `app/(auth)/`, `features/shell/` |
| 25 | `X4` | Today Workspace Feature | `features/today/` |
| 26 | `X5` | 03 Opportunity & Evidence UI | `features/opportunity/` |
| 27 | `X6` | Primary Assignment / Chat & Model Selector UI | `features/assignment/` |
| 28 | `X7` | 04 Deliverables & File Reopen Check UI | `features/deliverables/` |
| 29 | `X8` | Administration, Bot & Capability UI | `features/administration/` |
| 30 | `X9` | Workboard, Branch Queue & Blind Review UI | `features/workboard/` |
| 31 | `E1` | Synthetic Fixtures & Promptfoo Runner | `fixtures/v1/`, `eval/runner/` |
| 32 | `E2` | Offline `x-eval` & RC8 Statistical Engine | `eval/scoring/` |
| 33 | `Q1` | Multi-Tenant / OS Sandbox Escape Audit | `tests/isolation/` |
| 34 | `Q2` | Fault Injection, 500ms Stall & Race Tests | `tests/faults/` |
| 35 | `H` | Isolated Recovery & `recoveryId` Fencing | `tests/recovery/` |
| 36 | `W` | Playwright Web E2E Acceptance | `tests/e2e/web/` |
| 37 | `X10` | Usage & Metering Breakdown UI | `features/usage/` |
| 38 | `X11` | Inbox Projection & Triage UI | `features/inbox/` |
| 39 | `K3` | Source Mirrors & Reconciliation | `src/domain/reconciliation/` |
| 40 | `Z1` | Synthetic Morning/Evening Daily Checks | `src/domain/daily/` |
| 41 | `Z2` | Incident Dedup, Escalation & Closure | `src/domain/incidents/` |
| 42 | `W2` | Dual-Device Mac/iPhone Safari Verification | `tests/e2e/devices/` |

### Optional Pilot & Read-Only Seats
- **Optional Pilot Roles (Out of Mainnet)**: `OG` (`experiments/gateway/`), `OP` (`experiments/occ-read/`).
- **Read-Only Non-Author Reviewers**: `RV1`, `RV2`, `RV3` (zero write paths).
