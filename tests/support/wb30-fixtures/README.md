# OOH-WB1230-BE Wave C-1 · Isolated 29-Sample Acceptance Fixtures & 3041 Live Preview

Strictly isolated acceptance fixture harness (`tests/support/wb30-fixtures/**`) covering all **15 pages / 29 scenarios** of `tests/e2e/web/wb30/wb30.spec.ts` with `realModelCalls === 0` and zero mutations to product routes or `tests/e2e/web/wb30/**`.

## Architecture

- **29 Isolated Origins**: `http://127.0.0.1:45101`–`45129`, each backed by its own `Plane1RuntimeServer` (`45201`–`45229`), its own `Wb30Runtime` (`FixedClock` locked to `2026-12-31T01:00:00.000Z` / `Asia/Shanghai`, `seedVersion = wb30-c1-seed-v1`), its own persistent `wb30-state.json`, its own CSPRNG `sessionToken`, and its own isolated PostgreSQL 18 database cloned from `wb30_c1_template` on loopback port `54342`.
- **Same-Origin Read-Only `/__acceptance/readback` Proxy**: Mounted strictly on acceptance origins (`45101`–`45129`). Enforces `GET`-only (`405`), exact loopback same-origin (`403` on cross-origin / cross-site / bad Host), session auth (`401`), zero redirects, and zero write side effects. Projects live backend stores, immutable audit logs, persistent receipts, and offline executor request captures via one scenario-agnostic projector (`readback-projector.ts`).
- **Protected Ports Guard**: Strictly refuses touching `3030`/`3039`/`3049` and `5432`/`54330`/`54339`.
- **Acceptance-Only Suite Boundary**: `tests/e2e/web/wb30/**` (`W-v1`) is excluded from root `playwright.config.ts` (`testIgnore: ['**/web/wb30/**']`) and never runs inside `pnpm test:e2e`. Execute it solely as an acceptance suite with its own `--config tests/e2e/web/wb30/playwright.config.ts` plus `WB30_TARGETS`.

## Commands (Node 24 + `pnpm@10.33.3`)

```bash
# Start / reset / stop the 29-sample isolated cluster and write wb30-targets.json
pnpm exec tsx tests/support/wb30-fixtures/cluster-manager.ts --start --targets-file /path/to/wb30-targets.json
pnpm exec tsx tests/support/wb30-fixtures/cluster-manager.ts --reset --targets-file /path/to/wb30-targets.json
pnpm exec tsx tests/support/wb30-fixtures/cluster-manager.ts --status
pnpm exec tsx tests/support/wb30-fixtures/cluster-manager.ts --stop

# Run deterministic 29-sample preflight (RFC 6901 pointers, security guards, initial + post-action stages)
pnpm exec tsx tests/support/wb30-fixtures/preflight.ts --targets-file /path/to/wb30-targets.json

# Manage independent Phase-2 live preview (Web 3041 / Runtime 19549 / PG18 54341)
pnpm exec tsx tests/support/wb30-fixtures/preview-3041.ts --start --pids-file /path/to/preview-3041-pids.json
pnpm exec tsx tests/support/wb30-fixtures/preview-3041.ts --smoke
pnpm exec tsx tests/support/wb30-fixtures/preview-3041.ts --status --pids-file /path/to/preview-3041-pids.json
pnpm exec tsx tests/support/wb30-fixtures/preview-3041.ts --stop --pids-file /path/to/preview-3041-pids.json
```
