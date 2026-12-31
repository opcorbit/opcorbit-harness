# macOS Local Infrastructure & Hardening Guide

> **Owner**: Role `J` (Environment & Local Infrastructure)  
> **Host**: `macos-host` (Apple Silicon `arm64`, macOS)  
> **Baseline**: `zanehu-ai/opcorbit-harness` Architecture v1.10 RC8 (`G01` / `C01` compliance)

---

## 1. Host Environment Baseline

| Component | Verified Value on `macos-host` | Notes |
|---|---|---|
| Node.js | `v24.18.0` (`/opt/homebrew/opt/node@24/bin/node`) | Matches RC8 `Node 24+` requirement |
| pnpm | `10.33.3` (`/opt/homebrew/bin/pnpm`) | **PATH caveat**: see Section 1.1 below |
| PostgreSQL 18 | `18.7 (Homebrew)` (`/opt/homebrew/opt/postgresql@18`) | Listening on `127.0.0.1:5432` and `[::1]:5432` via `brew services` |
| Git / GitHub CLI | `git 2.54.0` / `gh 2.89.0` | `gh` authenticated (`<github-user>`, `repo` / `workflow` scopes) |
| Secret Scanner | `gitleaks 8.30.1` | Mandatory zero-leak gate before push |
| Seatbelt | `/usr/bin/sandbox-exec` | Verified live with Node 24 (`EPERM` on net/fork/secrets) |
| Playwright | Not yet installed (`~/Library/Caches/ms-playwright` absent) | `/Applications/Google Chrome.app` is present; install Playwright browsers when E2E stage begins |
| Memory / Disk | `48 GiB` RAM / `286 GiB` free of `460 GiB` | `/System/Volumes/Data` at 35% used |

### 1.1 `pnpm` Corepack PATH Shadowing Caveat
On `macos-host`, `/opt/homebrew/opt/node@24/bin` precedes `/opt/homebrew/bin` in `PATH`. Because `/opt/homebrew/opt/node@24/bin/pnpm` symlinks to Corepack (`../lib/node_modules/corepack/dist/pnpm.js`), running bare `pnpm` in a repo without `"packageManager": "pnpm@10.33.3"` triggers an interactive Corepack download prompt for `pnpm@12.31.0` and can hang non-interactive scripts.

**Mitigations**:
1. Invoke `/opt/homebrew/bin/pnpm` or prepend `/opt/homebrew/bin` ahead of `/opt/homebrew/opt/node@24/bin` in `PATH` (or run `corepack disable pnpm`).
2. Pin `"packageManager": "pnpm@10.33.3"` in root `package.json` (Role `I` ownership).

---

## 2. PostgreSQL 18 Security Contract (`G01` / `C01`)

Managed idempotently by [`scripts/local/pg-bootstrap.sh`](../../scripts/local/pg-bootstrap.sh) and verified deterministically by [`scripts/local/pg-verify-scram.sh`](../../scripts/local/pg-verify-scram.sh).

### 2.1 Configuration & Authentication Invariants
- **Service**: `brew services start postgresql@18` (`PGDATA=/opt/homebrew/var/postgresql@18`).
- **Bootstrap Order**: `pg-bootstrap.sh` generates/loads `~/.config/opcorbit-harness/pg-dev.env` (`chmod 600`) first, initializes empty `PGDATA` with `initdb --auth=scram-sha-256 --pwfile=<chmod-600-temp-file>`, verifies `SHOW data_directory == PGDATA` and `SHOW server_version == 18.x`, and restarts PostgreSQL automatically whenever `listen_addresses` or `port` changes.
- **Zero Exported Secrets**: Both `pg-bootstrap.sh` and `pg-verify-scram.sh` parse `pg-dev.env` into non-exported shell variables only (never `set -a; source`), invoke every `psql` command with `-w`, and authenticate solely via ephemeral `chmod 600` `PGPASSFILE` cleaned up on `EXIT`.
- **Network Binding**: `listen_addresses = 'localhost'` (`127.0.0.1:5432` and `[::1]:5432` only; never `0.0.0.0`, enforced by `pg-verify-scram.sh`).
- **Password Hashing**: `password_encryption = 'scram-sha-256'` in `postgresql.conf`; all role verifiers in `pg_authid` must begin with `SCRAM-SHA-256$`.
- **`pg_hba.conf` Lockdown**:
  - Parsed field-by-field statically AND audited live via `pg_hba_file_rules`.
  - Every non-comment entry MUST use `scram-sha-256` (covering `local`, `127.0.0.1/32`, and `::1/128`) and loopback-only addresses.
  - **ZERO `trust`**, **ZERO `peer`**, **ZERO `md5`**, and **ZERO `ident`** rules.
  - Explicit role scoping: admin (`<local-admin>`) -> `all`; `opcorbit_app,opcorbit_ctrl` -> `opcorbit_harness,opcorbit_harness_test` only.
  - Negative login rejection is verified across IPv4 (`127.0.0.1`), IPv6 (`::1`), and local Unix socket for both no-password and wrong-password attempts.
  - Any OS sandbox user (`_opcorbit_sandbox` / `opcorbit_sandbox`) is strictly excluded from `pg_hba.conf` and has no PostgreSQL role.

### 2.2 Roles, Databases & Timeouts
| Role | Privileges | Timeouts | Databases |
|---|---|---|---|
| `<local-admin>` | Superuser (bootstrap/admin only) | Default | `all` |
| `opcorbit_app` | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`; owner of app DBs + `USAGE, CREATE` on `public` | Default | `opcorbit_harness`, `opcorbit_harness_test` |
| `opcorbit_ctrl` | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`; `CONNECT` on app DBs + `USAGE` only on `public` (denied `CREATE TABLE`) | `lock_timeout = '150ms'`, `statement_timeout = '500ms'` | `opcorbit_harness`, `opcorbit_harness_test` |

`REVOKE ALL ON DATABASE ... FROM PUBLIC` and `REVOKE CREATE ON SCHEMA public FROM PUBLIC` are enforced on both databases. Migrations run as `opcorbit_app` should grant `opcorbit_ctrl` only the specific table-level privileges required for revocation epoch updates (`C01`).

### 2.3 Local Credential Storage (Zero Secrets in Git)
- All local credentials live strictly outside git in:
  ```text
  ~/.config/opcorbit-harness/pg-dev.env   (directory mode 0700, file mode 0600)
  ```
- Exported variables: `PGHOST`, `PGPORT`, `PGDATA`, `PG_ADMIN_USER`, `PG_ADMIN_PASSWORD`, `PG_ADMIN_DATABASE_URL`, `PG_APP_USER`, `PG_APP_PASSWORD`, `PG_CTRL_USER`, `PG_CTRL_PASSWORD`, `PG_DB_DEV`, `PG_DB_TEST`, `DATABASE_URL`, `DATABASE_URL_TEST`, `CONTROL_DATABASE_URL`, `CONTROL_DATABASE_URL_TEST`.
- **Never** copy `pg-dev.env` into any repository or print its contents in logs/PRs.

---

## 3. macOS Seatbelt (`G01`) & Low-Privilege OS Sandbox User Contract

### 3.1 Seatbelt (`sandbox-exec`) Verified Minimal Profile for Node 24
Live smoke testing on `macos-host` (`Node v24.18.0` via Homebrew) established that under `(deny default)`:
- Homebrew Node 24 requires read-only access to `/opt/homebrew/etc/openssl@3` (for `openssl.cnf`) in addition to `/opt/homebrew/{Cellar,opt,lib}`, `/usr/lib`, `/System/Library`, `/Library/Preferences`, `/private/var/db`, `/dev`.
- `(allow process-exec (literal "<realpath-of-node>"))` + `(deny process-fork)` allows `sandbox-exec` to launch Node 24 while blocking ALL child `fork`/`posix_spawn`/`exec` calls after init (`EPERM` for both `/bin/echo` and `process.execPath`).
- `(deny network*)` blocks outbound TCP (`1.1.1.1:443`), loopback PostgreSQL IPv4 (`127.0.0.1:5432`) and IPv6 (`[::1]:5432`), local `/api/v1` (`127.0.0.1:3000`), and local PostgreSQL Unix domain sockets (`/tmp/.s.PGSQL.5432`) with `EPERM`.
- `(deny default)` plus explicit `(deny file-read* ...)` blocks access to host secrets (`~/.config/opcorbit-harness/pg-dev.env` and `~/.ssh`) with `EPERM`.
- Until `_opcorbit_sandbox` is provisioned via interactive `sudo`, `scripts/local/health.sh` explicitly emits `SANDBOX_OS_USER=PENDING_SUDO` so OS-user isolation is never conflated with Seatbelt-only process isolation.

Re-run the live Seatbelt + PG health check anytime via:
```bash
bash scripts/local/health.sh
```

### 3.2 Dedicated Low-Privilege OS Sandbox User (`_opcorbit_sandbox`)
Creating a local macOS system account requires interactive `sudo` authentication (`sudo -n` is disabled by default). Run the following idempotent one-line command once on your macOS host to provision `_opcorbit_sandbox` (non-admin, hidden, `/usr/bin/false` shell, `/var/empty` home, dedicated group, zero DB login rights, excluded from `pg_hba.conf`):

```bash
sudo bash -euo pipefail -c 'USER_NAME="_opcorbit_sandbox"; DS_USERS_NODE="/Users"; if id "$USER_NAME" >/dev/null 2>&1; then echo "[ok] $USER_NAME already exists: $(id "$USER_NAME")"; exit 0; fi; NEXT_ID="$(for i in $(seq 350 499); do dscl . -list "${DS_USERS_NODE}" UniqueID | awk "{print \$2}" | grep -qx "$i" && continue; dscl . -list /Groups PrimaryGroupID | awk "{print \$2}" | grep -qx "$i" && continue; echo "$i"; break; done)"; [ -n "$NEXT_ID" ] || { echo "No free system UID/GID in 350..499" >&2; exit 1; }; dscl . -create "/Groups/${USER_NAME}"; dscl . -create "/Groups/${USER_NAME}" PrimaryGroupID "$NEXT_ID"; dscl . -create "/Groups/${USER_NAME}" RealName "OpcOrbit Harness Sandbox Group"; dscl . -create "${DS_USERS_NODE}/${USER_NAME}"; dscl . -create "${DS_USERS_NODE}/${USER_NAME}" UniqueID "$NEXT_ID"; dscl . -create "${DS_USERS_NODE}/${USER_NAME}" PrimaryGroupID "$NEXT_ID"; dscl . -create "${DS_USERS_NODE}/${USER_NAME}" UserShell "/usr/bin/false"; dscl . -create "${DS_USERS_NODE}/${USER_NAME}" NFSHomeDirectory "/var/empty"; dscl . -create "${DS_USERS_NODE}/${USER_NAME}" RealName "OpcOrbit Harness Sandbox User"; dscl . -create "${DS_USERS_NODE}/${USER_NAME}" IsHidden 1; dscl . -create "${DS_USERS_NODE}/${USER_NAME}" Password "*"; echo "[created] $(id "$USER_NAME")"'
```

Verify after creation:
```bash
DS_USERS_NODE="/Users" && \
  id _opcorbit_sandbox && \
  dscl . -read "${DS_USERS_NODE}/_opcorbit_sandbox" UniqueID PrimaryGroupID UserShell NFSHomeDirectory IsHidden && \
  bash scripts/local/env-check.sh && \
  bash scripts/local/pg-verify-scram.sh
```

---

## 4. Quick Operational Commands

```bash
# 1. Audit host environment
bash scripts/local/env-check.sh

# 2. Idempotently bootstrap / reconcile PostgreSQL 18 hardening
bash scripts/local/pg-bootstrap.sh

# 3. Run strict SCRAM-SHA-256 & pg_hba.conf positive/negative verification
bash scripts/local/pg-verify-scram.sh

# 4. Run full local health check (PG 18 + live Seatbelt G01 isolation probe)
bash scripts/local/health.sh
```

---

## 5. Clean Rebuild Procedure (PostgreSQL 18 Reset)

If you ever need to wipe local dev/test databases and rotate all local PostgreSQL 18 credentials from scratch:

```bash
# 1. Stop PostgreSQL 18
brew services stop postgresql@18

# 2. Remove local data directory and credential file (DESTRUCTIVE to local dev/test DBs only)
rm -rf /opt/homebrew/var/postgresql@18
rm -f ~/.config/opcorbit-harness/pg-dev.env

# 3. Re-initialize, harden, and verify from scratch
bash scripts/local/pg-bootstrap.sh
bash scripts/local/pg-verify-scram.sh
bash scripts/local/health.sh
```
