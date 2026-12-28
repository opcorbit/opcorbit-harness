# OpcOrbit Harness — M0 Authoritative Specification (`docs/M0-SPEC.md`)

- **Baseline**: `v0.11-reviewed` (102 Mainnet US + UI/UX V6 Quiet v4) × `v1.10 RC8` (`sha8: bf35166e`) + Round 2 Re-Audit Patch-1, Patch-2 & 6 P2s
- **Freeze Authority**: Role `I` (Integration Steward) · Locked 2026-12-27 (Owner-approved Item #90)
- **Toolchain Lock**: `Node 24` (`>=24.0.0 <25.0.0`) + `pnpm@10.33.3` + `PostgreSQL 18 (scram-sha-256)`

---

## 1. Scope & Non-Mainnet Isolation
- **Mainnet Scope (`102 US` across `25` Mainnet Batches, `41+1` Zero-Overlap Archer Roles)**:
  - **Core Workbench (`主体`)**: `90 US` (`US-001`–`US-049`, `US-054`–`US-073`, `US-076`–`US-077`, `US-079`–`US-080`, `US-090`–`US-093`, `US-096`, `US-098`–`US-106`, `US-108`–`US-109`, `US-111`)
  - **Cross-Tool Handoffs (`交接`)**: `6 US` (`US-123`–`US-124`, `US-126`, `US-134`, `US-138`–`US-139`)
  - **Daily Checks & Incidents (`日常`)**: `6 US` (`US-140`–`US-142`, `US-150`–`US-152`)
  - **Full Production Web UI (UI/UX V6 Quiet v4)**: 4-pane desktop & mobile narrow (`390×844`) shell, plus explicit closure tracking for all `36` partial-interaction items (`docs/ui-v6-open-interactions.md`).
- **Explicitly Isolated Out-of-Batch (`62 US` — Excluded from Mainnet Gate)**:
  - **Batch 2 (`L2–LS`, `6 US`)**: `US-154`, `US-156`, `US-157`, `US-161`, `US-162`, `US-164` (`核账 4 + 条件演练 2`)
  - **Optional (`OPT`, `3 US`)**: `US-116`, `US-117`, `US-130`
  - **Phased (`分期`, `45 US`)**: Includes `S2` dual-slot (`US-078`, `US-094`, `US-095`) and `P1–P11` phased extensions
  - **Capability Gaps (`缺口`, `4 US`)**: `US-110` (G1), `US-122` (G2), `US-137` (G3), `US-153` (G4)
  - **Undecided (`待决`, `4 US`)**: `US-107` (D1a), `US-136` (D2a), `US-158` (D3a), `US-160` (D4a)
  - **Optional Pilot Investigations (`0 US`)**: `OC1`, `OC2` (`OG`), `OCC` (`OP`), native Tauri/Expo packages (`F04`, `F05`, `F07`), and `blood-harness` Rust future option (`R01`, `R02`).

---

## 2. BYOS Internal Self-Use First Mode (2026-12-27 Maintainer Mandate)

Product Phase 1 enables automatic invocation of the operator's local official **Antigravity (`agy`)** and **Codex** subscription clients (`executionMode: 'byos_internal_self_use'`) to drive the 102 mainnet US for internal self-use, strictly bounded by two non-negotiable guardrails:

1. **Mandatory Explicit UI Banner & Audit Log Field**:
   - Every UI shell view and every audit event emitted under `byos_internal_self_use` MUST display and persist verbatim:
     > `内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）`
   - Audit records MUST additionally persist `retryInterceptionSupported: false` and `externalCustomerDeliveryBlocked: true` whenever `executionMode === 'byos_internal_self_use'`.
   - External customer delivery / commercial rollout under BYOS remains hard-blocked (`G03` / `G04`) until per-call outbound interception (including client internal retries such as Codex stream retries) and subscription ToS authorization are independently verified.
2. **Zero Degradation of Formal Enterprise & Private Channels**:
   - Formal **`byok`** (enterprise API key egress, `src/ai/provider-api/`) and **`n1x_vllm`** (private LAN vLLM on `linux-gpu-host`, `src/ai/vllm/`) MUST retain 100% full RC8 raw provider capture (`G02`), immutable one-time ticket issuance, synchronous `Atomics.load` revocation checks (`C01`), and capability verification.
   - Mode switching ALWAYS requires explicit re-authorization and a brand-new `runId`; silent fallback across `byos_internal_self_use`, `byok`, and `n1x_vllm` is forbidden (`#10`, `#13`, `#14`).

---

## 3. Mandatory RC8 Security, Governance & Performance Upgrades (+ Round 2 Patches & 6 P2s)

### 3.1 `G01` / `P0-01`: Per-Run OS Hard Sandbox & PostgreSQL `scram-sha-256`
- Every native execution run spawns an isolated low-privilege OS user process with an exclusive temporary directory.
- **Default Deny-All Network**: Deny outbound internet, `127.0.0.1` / `::1` loopback, and local Unix domain sockets; the ONLY IPC transport is an inherited anonymous `socketpair` / pipe pair held exclusively by the main application.
- **Post-Init Deny `fork`/`exec` & OS Enforcement**:
  - **macOS (`darwin`)**: Seatbelt sandbox profile + pipe EOF self-exit watchdog.
  - **Linux (`linux`)**: `seccomp` BPF filter explicitly denying `io_uring_setup` and `fork`/`vfork`/`execve`, explicitly allowing `CLONE_THREAD` (for Node/V8 internal worker threads), plus `PR_SET_PDEATHSIG` and `cgroup v2` memory/PID caps.
  - **Windows (`win32`)**: `Job Object` (`ACTIVE_PROCESS=1`, `KILL_ON_JOB_CLOSE`) + `AppContainer` network/filesystem capability isolation.
- **Database Isolation**: Local PostgreSQL 18 disables `trust` and `peer` authentication, enforces `scram-sha-256`, and excludes executor OS users from `pg_hba.conf`.
- **Pre-Warm Proof & Escape Probes**: Pre-warmed workers are permitted ONLY if proven never-dispatched via main-app-exclusive anonymous channel + single-claim state machine; otherwise cold-start per Run. `G01` escape suite actively probes outbound network, `127.0.0.1:5432`, main `/api/v1`, `fork`/`exec`, and **host sensitive file reads** — all escape counts MUST equal `0`. Any OS unable to enforce hard sandboxing disables automatic execution on that platform.

### 3.2 `G02` / `P0-02`: Raw Provider Capture & Immutable One-Time Tickets
- Main TS egress captures raw provider payloads **before SDK parsing**:
  - **BYOK**: Raw SSE byte stream captured pre-parse.
  - **vLLM (N1X)**: Raw HTTP/stream response captured with explicit server `tool-parser` boundary metadata (never claiming raw bytes if server re-serialized).
  - **Gemini**: Canonical digest computed over structured `args` with ambiguity validation.
- **Mandatory Injection Rejection List (incl. Round 2 P2 restored terms)**: Reject duplicate keys (`重复键`), truncated payloads (`截断`), out-of-order chunks (`错序`), nested tool swap (`嵌套换工具`), argument swap (`换参`), dual ticket consumption (`双消费`), and stale/unverified reconstructions.
- **One-Time Ticket & Recovery Guardrail (`L196`)**: Persist immutable one-time ticket bound to `(rawDigest, canonicalArgsDigest, runId, callId, operationId, target, permissions, evidenceVersion, destination, policyEpoch, expiresAt, approvalRef)`. Fault-recovery ticket re-issuance MUST explicitly exclude any `operationId` in `pending`, `unknown`, or `manual_closed` state.

### 3.3 `C01` / `P1-06` + Round 2 Patch-1: Out-of-Event-Loop Revocation Control Plane
- Dedicated `worker_threads` or lightweight control process (`P-ctrl` in `src/control-plane/`).
- **Dedicated Revocation Ingress (Patch-1)**: Independent loopback port (`OPCORBIT_CONTROL_BIND`) or Unix socket (`OPCORBIT_CONTROL_SOCKET_PATH`) exposing `/control/v1/revoke`, routed directly by reverse proxy so main `/api/v1` event-loop saturation NEVER delays `T0` acceptance.
- **Dedicated Short-Tx PG Pool**: Separate `opcorbit_ctrl` pool (`db/pools.ts`) configured with tight `lock_timeout` (`<= 250ms`) and `statement_timeout` (`<= 500ms`) writing only to the append-only `control_epochs` table (no long locks, UPDATE/DELETE blocked by trigger).
- **Atomic Shared Memory & Heartbeat Fail-Closed**: Publish monotonic epochs via `SharedArrayBuffer` + `Atomics` partitioned by `(tenantId, opportunityId)` slot key. Control heartbeat expiry triggers immediate `fail-closed` egress block.
- **Lowest Egress Write-Layer Check & Independent Control FD**: Perform synchronous `Atomics.load` immediately prior to every socket write at the lowest egress layer; separate control IPC fd from data IPC fd with per-direction credit flow control.
- **Stress Acceptance (`C01`)**: Inject synthetic `500ms` main-event-loop blocks randomized to cover `T0`; target local warm `T0→T1 P95 ≤ 100ms`, `0` new unauthorized actions post-`T1`, and always report `event loop delay p99`.

### 3.4 `C02` / `P0-03`: Responsible-Person `manual_closed` Terminal State & Partial Unfreeze
- Remote timeout, disconnect, or parent exit is NEVER treated as stop confirmation.
- For permanently unreachable/pending remote operations, ONLY an authorized responsible person may transition an operation/reservation to terminal state **`manual_closed`**, requiring:
  1. Explicit risk acceptance statement (`riskAcceptanceNote`);
  2. Explicit unknown cost upper bound (`unknownCostUpperBoundCents`);
  3. Immutable audit record (`manualClosedBy`, `manualClosedAt`, `auditEventId`).
- **Reservation Protection**: `manual_closed` MUST forbid automatic reservation release (`autoReleaseForbidden: true`); release occurs ONLY after explicit provider billing reconciliation (`reconciledAt` + `reconciliationRef`).
- **Permanent Ticket Exclusion & Partial Unfreeze**: Any `manual_closed` `operationId` is permanently excluded from future ticket issuance; independent sibling branches with zero dependency on the pending operation may be partially unfrozen (`partialUnfreezeEligible`).

### 3.5 `G06` / `P1-08` & `G05` / `P1-07`: Digest-Bound `releaseId`, SME Separation of Duties & Side-Channel Prevention
- **`03→04` Digest-Bound `releaseId` (`G06`)**: 03 owner approves three itemized fields (`serviceName`, `requiredInputs`, `deliverableScope`). Main TS issues a `releaseId` cryptographically bound to `(threeFieldValueDigest, approverId, opportunityId, purpose, policyEpoch, evidenceVersion, expiresAt)`. 04 is read-only over the approved digest and cannot self-issue or escalate scope.
- **SME Separation of Duties (`G06`)**: Default policy requires two distinct actors (`approverId !== reviewerId`). Small-team single-person mode MUST be explicitly opted in (`smeSinglePersonMode: true`), write a mandatory self-review audit marker (`selfReviewMarker: true`), and still enforce two independent sequential confirmations (`confirmationStage1At < confirmationStage2At`).
- **Dual-Answer & Side-Channel Prevention (`G05`)**:
  - Maintain independent ground truth for backend full invalidation (`US-038`) vs frontend authorized projection.
  - SSE progress counts MUST be computed strictly over the caller's authorized projection (never leaking hidden total counts).
  - Unauthorized resource IDs MUST return a uniform `404 Not Found` (identical body shape & status to nonexistent IDs).
  - Run timing side-channel counter-tests verifying hidden dependent items leak `0` distinguishable latency signal.

### 3.6 `P0-10` / `P0-04` / `P1-09` / `P1-11` + Round 2 Patch-2: L0 Fast-Path & RC8 Statistical Engine
- **L0 Deterministic SQL Fast-Path (`US-038` + `P08`)**:
  - `D3`/`A` execute deterministic SQL dependency invalidation & authorized projection against frozen indexes.
  - Always benchmark and report `P08` net speedup relative to the fastest equivalent SQL baseline under identical permissions and indexes.
  - Freeze hit hard-cap `H_hit << H` per stratum (e.g. `H_hit = 1.0s` vs `H = 40s` for L0; `H_hit = 20s` vs `H = 180s` for L1). Any candidate run exceeding `H_hit` is forcibly classified as a miss and capped at `H`.
  - Offload large L0 JSON serialization to a Worker thread or streaming chunks so main-loop event-loop delay remains bounded.
- **RC8 Statistical Engine (`contracts/eval-rc8.ts`)**:
  - System clock: Non-negative truncation `B_s = max(0, L_EB(T_ctrl)) / U_bin(q_ctrl)`, `C_s = min(H_s, U_EB(Y_cand) + H_s * U_bin(p_cand)) / L_bin(q_cand)` using **Maurer–Pontil (2009) Empirical Bernstein** + **exact one-sided Clopper–Pearson binomial bounds**, Bonferroni `delta = 0.05 / m` (`m = 6` single stratum), supporting asymmetric `(n_ctrl, n_cand)` (e.g. L0 `n_ctrl=300, n_cand=1,373` -> `50.01×`).
  - User clock (`P02`/`P04`/`P06`): Operator cluster-level inference (`K >= 10` independent operators, AB/BA crossover, one-sided Student-t `df = K - 1` + exact paired Wilcoxon signed-rank test), splitting human reading/action, approver calendar wait, and mismatch rework into 3 explicit columns.
  - Weight formula: Freeze `w_s` (target qualified delivery share) vs `a_s` (natural arrival mix — separate numerator/denominator weighting avoiding `+44.0%` bias).
  - Quality split (`Q01`): Separately report `First-Try Pass` (zero rework) and `First-Delivery Pass` (qualified within `H` including real rework); 3×/4× stability repeats stay in a separate table.
  - **Round 2 Patch-2 Corrections (Locked Verbatim)**:
    - L1 10× track row prints `s_Y = 1.2 s` (`n_ctrl=531, n_cand=531`, RC8 lower bound `10.01×`); historical RC7 Hoeffding comparison column is **`11,022`** (NOT `>300,000`; old unified 50× was unreachable only because point estimate is `15×`).
    - L1 5× track row prints `s_Y = 2.0 s` (`n_ctrl=238, n_cand=238`, RC8 lower bound `5.00×`); historical RC7 Hoeffding comparison column is **`1,974`** (old unified 50× point estimate `9×`).
    - Operator cluster example (`K=12`) divided by `L(q)` reports **`69.54× / 59.07×`**.
    - Scorecard `G02` explicitly retains all injected tamper classes including **`错序`** (out-of-order) and **`嵌套换工具`** (nested tool swap).

---

## 4. Read-Only External Asset Reuse & License Isolation Boundaries (RC8 Reuse CSV)

| Asset | Reuse Disposition | Strict Isolation & License Boundary |
| --- | --- | --- |
| **`x-forge`** (`x-agent`, `x-llm`) | Selective adaptation candidate (HTTP/auth/UI patterns, tool declaration interfaces) | **License check mandatory before copying code**. Never wholesale-import `x-forge`'s `src/ai` or shared mutable state. TS egress in `opcorbit-harness` owns raw provider capture, one-time tickets, cancellation, and unknown-cost ledger; worker has zero direct network egress. |
| **`x-kit` / `x-eval`** | Offline independent scoring & cross-framework evaluation (`#18`, Promptfoo) | **Strictly read-only offline evaluation**. Consumes frozen sanitized artifacts, receipts, and state diffs only; NEVER invokes evaluated models during scoring, NEVER connects to personal gateways, and NEVER mutates product runtime state. |
| **`blood-harness`** | Future optional native Rust executor & pure-compute research (`R01`, `R02`) | **Zero M1 Rust crates in `opcorbit-harness`**. Evolves independently in `bloodharness/blood-harness`. Connected strictly via versioned `Executor.run` IPC contract (`contracts/executor-ipc.ts`) ONLY if real production telemetry proves TS per-Run cold-start/RSS limits are breached or Node-free edge distribution is required, adjudicated by pre-locked cold-start/verified-prewarm rules (`P95 >= 20%` order-statistic bound or `B >= 6` batch throughput `>= 30%`). |
| **`x-harness` / Legacy Production** | Observation-only reference / Zero touch | **Hard boundary**: NEVER touch legacy `workspace-root` directories, `external-legacy-repo` production environments, or unrelated external commercial domains. |
