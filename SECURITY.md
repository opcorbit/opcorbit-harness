# Security Policy (`SECURITY.md`)

OpcOrbit Harness enforces defense-in-depth execution isolation, verifiable audit evidence, and fail-closed revocation. We appreciate responsible disclosure of any security issue.

## Core Security Invariants (RC8)

1. **`G01` OS Hard Sandbox & PG `scram-sha-256`**: Per-run low-privilege OS sandbox (`macOS Seatbelt` / `Linux seccomp-bpf + cgroup v2` / `Windows AppContainer`) with default deny-all network, post-init `fork`/`exec` denial, and PostgreSQL 18 `scram-sha-256` only (zero `trust`/`peer`, executor excluded from `pg_hba.conf`).
2. **`G02` Raw Provider Capture & One-Time Tickets**: Pre-SDK raw payload capture with tamper rejection and immutable one-time execution tickets.
3. **`C01` Out-of-Event-Loop Revocation Control Plane**: Dedicated `/control/v1/revoke` ingress, short-tx `opcorbit_ctrl` pool, append-only `control_epochs`, partitioned `SharedArrayBuffer`/`Atomics`, heartbeat `fail-closed`, and synchronous pre-write `Atomics.load`.
4. **`C02` Unknown-Cost `manual_closed`**: Remote timeouts never confirm stop; unresolved reservations require authorized closure with risk note and cost cap, block auto-release before reconciliation, and forbid ticket re-issuance.
5. **`G05` Uniform `404` & Authorized Projection**: Authorized-only SSE counts and byte-identical `404 Not Found` across unauthorized and nonexistent IDs.
6. **`G06` Digest-Bound Releases & SoD**: Downstream deliverables bind to approved field digests (`releaseId`) with two-actor SoD by default (or audited two-stage single-person opt-in).

## Supported Execution Modes

| Execution Mode | Status | Intended Scope | Notes |
| --- | --- | --- | --- |
| `byok` (`src/ai/provider-api/`) | Supported | Production / External Delivery | Full `G02` raw capture, `C01` atomic revocation, `C02` metering & tickets. |
| `n1x_vllm` (`src/ai/vllm/`) | Supported | Private / Air-Gapped Delivery | Loopback or private-LAN endpoints only; fail-closed on disconnect (zero cloud fallback). |
| `byos_internal_self_use` | Restricted | **Internal Self-Use Only** | Loopback-only (`127.0.0.1`), mandatory verbatim `INTERNAL_SELF_USE_NOTICE` ([contracts/identity.ts](contracts/identity.ts)), **external customer delivery hard-blocked**. Plane 1 (`packages/plane1-byos-drivers/`) runs local official CLI self-use drivers; Plane 2 commercial core (`src/delegation/codex/`) enforces strict sandbox while `src/delegation/agy/` stays restricted `fail-closed`. |

## Reporting a Vulnerability

**Please do NOT open a public GitHub issue for security vulnerabilities.** Send a private report to `security@opcorbit.com` with subject `[SECURITY] <concise summary>` including affected file paths, synthetic-data reproduction steps (never real credentials or customer data), and impacted invariants (`G01`/`G02`/`C01`/`C02`/`G05`/`G06` or Desktop `F04`/`F05`).

- **Response Targets**: Acknowledgement within 3 business days; triage within 7 business days; coordinated disclosure prior to public details.
- **Out of Scope**: Pre-existing host root compromise, intentionally disabling documented security controls, or scanner noise without a concrete exploit path.
