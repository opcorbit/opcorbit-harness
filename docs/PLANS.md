# Execution Plans (`docs/PLANS.md`)

> Unified execution roadmap for `zanehu-ai/opcorbit-harness` (`v0.11` 102 mainnet US × `v1.10 RC8 bf35166e` + Round 2 Patch-1/2 + UI/UX V6 Quiet v4). Machine-verifiable per-story status lives in `docs/feature-list.json`.

## 1. Vertical Delivery Stages (Stage 1 → Stage 3)

### Stage 1 · Foundation + First Vertical Slice (`M0 → M1` · Batches `G0, F0, A1, R0, F1, K0`)
- **`G0` (M0a · Completed/Absorbed)**: Canonical repository `zanehu-ai/opcorbit-harness@02742701` bootstrapped with `gitleaks = 0`; Role `J` provisions PG 18 (`scram-sha-256`) and multi-machine `Node 24 + pnpm@10.33.3` on `~/workspace/zanehu-ai/opcorbit-harness`.
- **`F0` (M0b · Current Freeze)**:
  - Flat zero-overlap directory cutover (remove empty `apps/` and `packages/`).
  - Role `I` freezes `docs/M0-SPEC.md`, `docs/feature-list.json` (102 mainnet US + 41+1 roles), `docs/ui-v6-open-interactions.md` (36 V6 items), `contracts/` (F0 + R0 pre-frozen + `Executor.run` IPC + RC8 stats), `db/` (Drizzle 0.45 schema, dual `app`/`ctrl` pools, `0000_f0_init.sql`), `fixtures/v1/` (synthetic dual-opportunity A/B), Quiet v4 tokens + `client-runtime` + `X3` V6 4-pane/mobile shell (`US-001, US-004`), and `tests/contracts/`.
- **`A1` + `R0` + `F1` (M1a–M1b)**:
  - Storage/transactions (`A`), L0 deterministic SQL fast-path (`D3`), intersection auth (`P`), out-of-event-loop revocation control plane (`P-ctrl` with `/control/v1/revoke` + `SharedArrayBuffer`/`Atomics` + 500ms stall test), atomic commands (`B1`), lease/epoch dispatch (`B2`), OS-sandboxed `ToolLoopAgent` worker (`B3`), formal BYOK raw-capture egress (`K1`), metering/reservation ledger (`K2`), S1 single-active work graph (`O`), HTTP/SSE authorized projections (`U`), `R0` handoff contracts (`Y`), and initial V6 views (`X4, X5, X6, X9, X11`).
- **`K0` (M1c · Stage 1 Exit Gate)**:
  - `G01` OS sandbox escape count = `0` (macOS Seatbelt, Linux `seccomp`, Windows `AppContainer`);
  - `G02` raw provider injection rejection = `100%`;
  - `C01` randomized 500ms stall covering `T0`: `T0→T1 P95 ≤ 100ms`, `0` post-revocation unauthorized egress;
  - First real BYOK 03 opportunity verification vertical slice (`US-021`) + S1 single-active proof + non-author `RV1–3` audit.

### Stage 2 · Full 102-US Business Loop + Collaboration + Daily + N1X (`M2 → M3` · Batches `N0, F2, A2, A3a, A3b, A3, R2, N2, F3`)
- **`N0` + `F2` + `A2`**: Bot lifecycle (`T`, `X8`), `03→04` digest-bound `releaseId` + SME SoD (`L`, `D4`, `F`, `X7`), BYOS internal self-use mode with mandatory banner/audit + `manual_closed` terminal state (`S`, `G`, `C`, `K2`), N1X private vLLM (`V` on `linux-gpu-host`), daily/incident/reconciliation fixtures & usage UI (`Z1`, `Z2`, `K3`, `X10`).
- **`A3a` (13 US)**: Multi-turn chat, same-connection model switching `A→B→A`, preselect zero-call, leaf metering (`US-013`–`017`, `019`, `054`–`056`, `058`, `060`–`062`).
- **`A3b` (16 US)**: Full `03→04` loop with dual-opportunity A/B isolation, file reopen byte verification, `G05` dual-answer + SSE authorized counts + uniform 404 + timing side-channel proof, `G06` SME SoD (`US-018`, `026`–`030`, `032`–`039`, `108`–`109`).
- **`A3` (14 US)**: S1 multi-agent workboard, plan-only, mid-flight insert, partial-failure selective retry, 3-seat blind review, `US-098` revocation + `manual_closed` & partial unfreeze (`US-071`–`073`, `077`, `079`–`080`, `090`–`093`, `096`, `099`–`101`).
- **`R2` (6 US) + `N2` (6 US) + `F3`**: Cross-tool handoffs (`US-123`–`124`, `126`, `134`, `138`–`139`), synthetic daily checks & incident dedup (`US-140`–`142`, `150`–`152`), and `F3` delivery freeze of all 102 US routes, error codes, fixtures, and negative cases.

### Stage 3 · M4 Statistical & Web Acceptance + M5 Dual-Device Sign-Off (`T4, K4, M4, EX4, T5, D5, C5, R5, N5, SIGN`)
- **`T4` + `K4` + `M4` + `EX4`**: Clean rebuild & isolated PG restore (`recoveryId` fencing against same-fence stale leases), BYOK + N1X real proofs + `#18` Promptfoo 3-framework blind eval + `x-eval` offline scoring, RC8 statistical batch engine on `linux-gpu-host` (`L0` `n=1,142` or `n_ctrl=300/n_cand=1,373`; `L1` `531/238`; Maurer–Pontil Empirical Bernstein + exact binomial + `P08` SQL net gain + First-Try/First-Delivery split), independent `RV1–3` verification of 18 groups + `F01–03` + `BOT-1–4` + `SW01–15` + Core 25 metrics.
- **`T5` → `D5/C5/R5/N5` → `SIGN`**: Controlled LAN HTTPS device trust (`F06`), 80% Playwright Desktop/Mobile WebKit automation (~200 cells) + 20% Mac browser & real iPhone Safari verification (~50 cells including real file save/reopen & `F08` concurrent approval/revocation race), final `US-049` sign-off by non-author reviewers.

---

## 2. 25 Mainnet Batches Dependency Table

| # | Batch | Gate | Prerequisite | Primary Roles | Focus |
| --- | --- | --- | --- | --- | --- |
| 1 | `G0` | M0a | Scope & Approval | `I`, `J` | Repo bootstrap, toolchain & PG 18 readiness |
| 2 | `F0` | M0b | `G0` | `I`, `J`, `A`, `P`, `P-ctrl`, `B3`, `F`, `U`, `E1`, `Q1`, `X1–X3`, `W`, `W2` | Contracts (`F0+R0`), Drizzle 0.45 schema/migrations, A/B fixtures, Quiet v4 X3 shell |
| 3 | `A1` | M1a | `F0` | `A`, `P`, `P-ctrl`, `O`, `B1–B3`, `K1–K2`, `U`, `D3`, `E1–E2`, `Q1` | Core tx, intersection policy, out-of-loop `P-ctrl`, OS sandbox, L0 SQL fast-path |
| 4 | `R0` | Ext Design | `A1` | `P`, `U`, `A`, `O`, `Y`, `K2`, `X2`, `E1`, `W2` | Dual-target handoff, reply, mirror & receipt validation (pre-frozen in F0) |
| 5 | `F1` | M1b | `A1`, `R0` | `O`, `B1–B2`, `K2`, `U`, `Q2`, `W`, `X2`, `X4–X6`, `X9`, `X11` | Single-active run, revocation stress (`C01`), recovery stubs, `SW03/07/12` |
| 6 | `K0` | M1c | `F1` | `K1`, `B1–B3`, `K2`, `U`, `E1–E2`, `P`, `D3`, `H`, `Q1–Q2` | First real BYOK vertical slice (`US-021`) + S1 proof |
| 7 | `N0` | Daily Design | `F1`, `R0` | `A`, `P`, `U`, `O`, `K2`, `E1`, `X4`, `X9`, `X11`, `Z1`, `Z2`, `K3` | Synthetic daily windows, incident cycles & reconciliation fixtures |
| 8 | `F2` | M2a | `N0` | `S`, `V`, `T`, `Y`, `L`, `D4`, `F`, `K1–K2`, `U`, `X6–X8` | Bot/release/marketing wiring + BYOS common & N1X contracts |
| 9 | `A2` | M2b | `F2`, `K0` | `G`, `C`, `V`, `O`, `B2–B3`, `P`, `Q1–Q2`, `X2`, `X9`, `W`, `E1` | Four-channel adapters (`BYOK`, `N1X`, internal-self-use `agy`/`Codex`) |
| 10 | `A3a` | M3 Chat | `A2` | `Y`, `T`, `P`, `B1–B2`, `K1–K2`, `U`, `X2`, `X6`, `X8`, `X10`, `W` | Multi-turn chat, model switch `A→B→A`, leaf usage (`13 US`) |
| 11 | `A3b` | M3 Business | `A3a` | `D3`, `L`, `D4`, `F`, `P`, `B1`, `U`, `X5–X7`, `O`, `W`, `Q1` | Full `03→04` loop, `G05` dual-answer/side-channel, `G06` SoD (`16 US`) |
| 12 | `A3` | M3 Collab | `A3b` | `O`, `B1`, `U`, `Y`, `P`, `K2`, `B2`, `X4`, `X9`, `Q2`, `W`, `E1–E2` | S1 multi-agent workboard, blind review, `C02` `manual_closed` (`14 US`) |
| 13 | `R2` | Cross-Tool | `A3`, `R0` | `Y`, `O`, `P`, `B1`, `U`, `K3`, `K2`, `S`, `X6`, `X9`, `X2`, `W`, `Q2` | Cross-tool handoffs, dual-target return & mirror dedup (`6 US`) |
| 14 | `N2` | Daily Loop | `R2`, `N0` | `Z1`, `Z2`, `O`, `Y`, `P`, `B1`, `U`, `X4`, `X9`, `X11`, `W`, `Q2`, `X2` | Synthetic morning/evening briefs & 13→2 incident closure (`6 US`) |
| 15 | `F3` | M3b | `N2` | `I`, `A`, `P`, `Q1–Q2`, `H`, `K2`, `E1–E2`, `X2`, `X8`, `X10`, `W`, `W2` | Delivery freeze across all 102 US |
| 16 | `T4` | M4 Functional | `F3` | `J`, `H`, `A`, `B1–B3`, `P`, `D3`, `T`, `L`, `D4`, `F`, `W` | Clean rebuild, isolated restore & `#02–09/#11/#12` |
| 17 | `K4` | M4 Channels | `T4` | `K1–K2`, `G`, `C`, `S`, `V`, `B3`, `E1–E2`, `Q1–Q2`, `W`, `P` | Channel proofs (`#01/#10/#13–17`) + `#18` Promptfoo 3-way |
| 18 | `M4` | M4 Web Gate | `K4` | `O`, `B1`, `U`, `Y`, `K2`, `X1–X3`, `X5–X6`, `W`, `E2`, `P` | Independent audit of 18 groups, `F01–03`, `BOT-1–4`, `SW01–15`, Core 25 |
| 19 | `EX4` | M4 Increment | `M4` | `Y`, `Z1–Z2`, `O`, `K3`, `K2`, `X10–X11`, `W`, `Q1–Q2`, `E2`, `H` | 12 incremental handoff/daily US Web + recovery proof |
| 20 | `T5` | M5a | `EX4` | `P`, `U`, `A`, `X2`, `J`, `Q1`, `W2` | Controlled HTTPS & `F06` device trust / revocation wipe |
| 21 | `D5` | M5b | `T5` | `W`, `W2`, `X2–X3`, `X6–X7`, `Y`, `F`, `K1`, `G`, `C`, `V`, `H` | 176 single-device Mac/iPhone cells (80% Playwright + 20% real device) |
| 22 | `C5` | M5c | `D5` | `P`, `A`, `F`, `X2`, `U`, `J`, `W`, `W2`, `Q1–Q2`, `Y`, `K2`, `X9` | 32 cross-device handoff cells incl. `F08` concurrency & revocation race |
| 23 | `R5` | M5 Cross-Tool | `C5`, `R2` | `W`, `W2`, `Q1–Q2`, `P`, `U`, `X2`, `K2`, `E2`, `Y` | 20 cross-tool dual-device cells |
| 24 | `N5` | M5 Daily | `R5`, `N2` | `W`, `W2`, `Z1–Z2`, `X4`, `X9`, `X11`, `X2`, `Q1–Q2`, `E2` | 22 daily & incident dual-device cells |
| 25 | `SIGN` | M5d | `N5` | `W`, `W2`, `Q1–Q2`, `H`, `E2` (+ `RV1–3`) | `US-049` consolidated M4/M5 evidence pack & non-author sign-off |

---

## 3. 41+1 Zero-Overlap Archer Ownership Reference
The complete disjoint directory prefix map for Role `I` + all `41+1` (`P-ctrl`) workbench roles + optional `OG`/`OP` is locked in `docs/ARCHITECTURE.md` and machine-enforced by `docs/feature-list.json` and `tests/contracts/integrity.test.ts`.
