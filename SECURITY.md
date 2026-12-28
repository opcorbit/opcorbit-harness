# Security Policy (`SECURITY.md`)

OpcOrbit Harness is designed around defense-in-depth execution isolation, verifiable audit evidence, and fail-closed revocation. We appreciate responsible disclosure of any security issue.

## Security Boundaries & Core Invariants

OpcOrbit Harness enforces six architectural security invariants (`v1.10 RC8`):

1. **`G01` OS Hard Sandbox & Database Isolation**: Per-run low-privilege OS sandbox (`macOS Seatbelt`, `Linux seccomp-bpf + cgroup v2 + PR_SET_PDEATHSIG`, `Windows Job Object + AppContainer`) with default deny-all network, post-init `fork`/`exec` denial, PostgreSQL 18 `scram-sha-256` authentication (zero `trust`/`peer`), and executor exclusion from `pg_hba.conf`.
2. **`G02` Raw Provider Capture & One-Time Tickets**: Pre-SDK raw payload capture with tamper rejection (duplicate keys, truncation, out-of-order chunks, nested tool swaps, argument swaps, dual ticket consumption) and immutable one-time execution tickets.
3. **`C01` Out-of-Event-Loop Revocation Control Plane**: Dedicated `/control/v1/revoke` ingress, short-transaction `opcorbit_ctrl` PostgreSQL pool, append-only `control_epochs`, partitioned `SharedArrayBuffer`/`Atomics`, heartbeat expiry `fail-closed`, and lowest write-layer synchronous `Atomics.load`.
4. **`C02` Unknown-Cost `manual_closed` Terminal State**: Remote timeouts never count as confirmed stops; unresolved remote reservations require explicit authorized responsible-person closure with risk note and cost upper bound, forbid auto-release prior to billing reconciliation, and permanently block ticket re-issuance.
5. **`G05` Side-Channel Prevention & Uniform `404`**: Authorized-projection-only SSE counts and byte-identical `404 Not Found` responses across unauthorized and nonexistent resource IDs.
6. **`G06` Digest-Bound Releases & Separation of Duties**: Downstream deliverables are strictly bound to approved field digests (`releaseId`), with two-actor approval/review separation by default and audited two-stage confirmation when single-person SME mode is explicitly opted in.

## Supported Execution Modes

| Execution Mode | Status | Intended Scope | Notes |
| --- | --- | --- | --- |
| `byok` (Enterprise API Egress) | Supported | Production / External Delivery | Full `G02` raw capture, `C01` atomic revocation, `C02` metering & tickets. |
| `n1x_vllm` (Private LAN / Air-Gapped vLLM) | Supported | Private / On-Premises Delivery | Strictly private/loopback endpoints only; fail-closed on disconnect (zero cloud fallback). |
| `byos_internal_self_use` (Local Official CLI) | Restricted | **Internal Self-Use Only** | Loopback-only (`127.0.0.1`); strict `codex` sandbox only (`agy` fail-closed); internal client retries cannot be individually intercepted; **external customer delivery is hard-blocked**. |

## Reporting a Vulnerability

**Please do NOT open a public GitHub issue for security vulnerabilities.**

Send a private report to:

- **Email**: `security@opcorbit.com`
- **Subject**: `[SECURITY] <concise summary of issue>`

Please include:
- A clear description of the vulnerability and affected component/file paths.
- Minimal reproduction steps or a proof-of-concept using synthetic data only (never include real credentials, tokens, or private customer data).
- Assessed impact against OpcOrbit Harness security invariants (`G01`/`G02`/`C01`/`C02`/`G05`/`G06`, Desktop `F04`/`F05`, or Mobile `F07`).

### Response Targets
- **Acknowledgement**: within 3 business days.
- **Triage & Initial Assessment**: within 7 business days.
- **Coordinated Disclosure**: we will work with reporters to verify fixes and publish a release advisory before public details are disclosed.

## Out of Scope
- Vulnerabilities requiring physical host root/admin compromise prior to launching the sandbox.
- Findings resulting solely from intentionally disabling documented security controls (for example, overriding loopback guards in `byos_internal_self_use` or re-enabling `trust` auth in PostgreSQL).
- Automated scanner noise without a concrete exploit path.
