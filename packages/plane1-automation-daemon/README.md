# `@opcorbit/plane1-automation-daemon`

Isolated Plane 1 automation runtime delivering Wave 3 foundational primitives (`R3-01`, `R3-02`, `R3-03`) under Apache-2.0 with zero GUI dependencies and strict Plane 1 / Plane 2 separation.

## Modules

- **`R3-01` `AutomationSchedulerDaemon`** (`src/scheduler.ts`, `src/cron.ts`, `src/templates.ts`)
  - Headless Node 24 scheduler supporting 5-field standard Cron (`Asia/Shanghai` UTC+8 fast path + arbitrary IANA timezones) and `one_shot` ISO-8601 tasks with automatic completion marking.
  - Wake-from-sleep catch-up with `last_scheduled_slot` tracking and `misfire_policy` (`coalesce_once` anti-storm deduplication or `skip`).
  - Graceful `SIGTERM` / `SIGINT` drain + loopback-only `/healthz` and `/readyz` HTTP probes.
  - Pure-string sanitized `launchd` plist generator (never writes to `~/Library/LaunchAgents`) plus Tailscale Funnel & Cloudflare Tunnel zero-public-bind templates.
- **`R3-02` `SignedInboundGateway`** (`src/gateway.ts`)
  - Enforces loopback-only binding (`127.0.0.1`), `<= 1 MiB` raw body cap, `±5 min` replay window, `deliveryId` / `eventId` deduplication, strict `plane === 'plane1'` guard, and full structured audit trail.
  - Constant-time `crypto.timingSafeEqual` verification for GitHub `X-Hub-Signature-256` (`pull_request` merged & `issues.labeled`) and Flashduty-style alert webhooks (HMAC-SHA256 / Bearer).
- **`R3-03` `SingleActiveLeaseCoordinator`** (`src/lease-coordinator.ts`, `sql/001_plane1_automation_leases.sql`)
  - Independent PostgreSQL 18 `plane1` schema DDL (`plane1.automation_jobs`, `plane1.automation_leases`, `plane1.automation_runs`, `plane1.inbound_dedup`, `plane1.cutover_audit_log`).
  - Exclusive single-active lease with monotonic `fencing_token`, hard partial unique constraint on `(job_id, idempotency_key)` for running/succeeded runs, silent suppression + accounting when `owner_plane === 'legacy_orca'`, mandatory explicit `cutoverApprovalReceipt` to transfer ownership to `ooh_plane1`, and cross-plane ACK rejection.

## Standalone Verification

```bash
# Typecheck
../../node_modules/.bin/tsc -p tsconfig.json --noEmit

# Unit, real HTTP gateway, and 20-way concurrency tests
../../node_modules/.bin/vitest run --config vitest.config.ts
```
