# Documentation Index (`docs/index.md`)

> Single table of contents for `zanehu-ai/opcorbit-harness`. Agents should navigate from here instead of blindly scanning the tree.

## Core System of Record (F0 Frozen)
- [M0-SPEC.md](./M0-SPEC.md) — Authoritative M0 specification: 102 mainnet US scope, BYOS Internal Self-Use First Mode mandate, all 8 RC8 upgrades + Round 2 Patch-1/Patch-2 + 6 P2s, and external reuse license boundaries.
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Locked v1.10 RC8 baseline (`bf35166e`), flat zero-overlap directory architecture, 41+1 (`P-ctrl`) Archer ownership table, Role `I` single-writer rule, and 4-machine coordinates.
- [PLANS.md](./PLANS.md) — Unified Stage 1–3 execution roadmap, 25 mainnet batches, and 41+1 Archer role ownership map.
- [DECISIONS.md](./DECISIONS.md) — Chronological Architectural Decision Records (`D-001` onward + 2026-12-27 RC8 & naming locks).
- [feature-list.json](./feature-list.json) — Machine-verifiable registry of all 102 mainnet US, non-mainnet isolated scope (62 US), and 41+1 disjoint Archer directory ownership.
- [ui-v6-open-interactions.md](./ui-v6-open-interactions.md) — Complete tracker of the 36 V6 partial-interaction items (`补交互`) scoped for F0→M4/M5 closure (plus pending-evidence index).
- [90-Day Bets](../BETS.md) · [Engineering OS](./engineering-os/README.md) ([Lanes](./engineering-os/lanes.md) · [Seven Principles](./engineering-os/seven-principles.md)) — 公开路线图、三通道分流、七项验收原则与回执。

## Frozen Architecture & Acceptance Baselines
- `docs/architecture/v1.10-rc8/` — Locked RC8 baseline (`OpcOrbit-Harness-Architecture-v1.10-RC8.html` `bf35166e` + 3 CSVs: Review Trace `77cf9a08`, 50× Scorecard `80b42247`, Reuse Matrix `e74622a7`).
- `docs/architecture/v1.9/` — Prior TypeScript v1.9 architecture, acceptance specs (`OPCORBIT-HARNESS-ACCEPTANCE.v1.9.json`), and frontend review (`v0.1`).
- `docs/reviews/` — Historical cross-model review & evidence archive imported from initial discovery (sanitized; `_lab/` excluded).

## Environment Setup (Owned Exclusively by Role `J`)
- `docs/setup/` — Local PostgreSQL 18 (`scram-sha-256`) and multi-machine setup runbooks maintained by Role `J`.
