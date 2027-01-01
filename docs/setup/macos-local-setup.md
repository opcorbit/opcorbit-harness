# macOS Local Infrastructure & Hardening Guide

> **Scope**: Reproducible PostgreSQL 18 (`scram-sha-256`) and macOS Seatbelt (`G01` / `C01`) setup for `zanehu-ai/opcorbit-harness` on Apple Silicon (`Node 24` + `pnpm@10.33.3`).

## 1. Prerequisites & `pnpm` PATH Caveat

- Required local tools: Homebrew `node@24`, `pnpm@10.33.3`, `postgresql@18`, `gitleaks`, and macOS `/usr/bin/sandbox-exec`. Run `bash scripts/local/env-check.sh` to inspect live host readiness.
- **Corepack PATH shadowing**: If `/opt/homebrew/opt/node@24/bin` precedes `/opt/homebrew/bin` in `PATH`, its `pnpm` shim may invoke Corepack. Prepend `/opt/homebrew/bin` ahead of `node@24/bin`, invoke `/opt/homebrew/bin/pnpm`, or run `corepack disable pnpm` (root `package.json` pins `"packageManager": "pnpm@10.33.3"`).

## 2. PostgreSQL 18 Security Contract (`G01` / `C01`)

Managed idempotently by [`scripts/local/pg-bootstrap.sh`](../../scripts/local/pg-bootstrap.sh) and verified deterministically by [`scripts/local/pg-verify-scram.sh`](../../scripts/local/pg-verify-scram.sh).

- **Bootstrap & Credentials**: Credentials live strictly outside git in `~/.config/opcorbit-harness/pg-dev.env` (dir `0700`, file `0600`). Both scripts parse variables without `set -a`, invoke `psql -w` via ephemeral `chmod 600` `PGPASSFILE` cleaned on `EXIT`, and never print secrets.
- **Network & Auth Lockdown**: `listen_addresses = 'localhost'` (`127.0.0.1:5432` & `[::1]:5432` only; never `0.0.0.0`), `password_encryption = 'scram-sha-256'`, and all `pg_hba.conf` rules strictly `scram-sha-256` (zero `trust`, `peer`, `md5`, `ident`). OS sandbox accounts (`_opcorbit_sandbox`) are excluded from `pg_hba.conf` and have no PostgreSQL role.
- **Negative Verification**: `pg-verify-scram.sh` verifies both no-password and wrong-password rejection across IPv4, IPv6, and local Unix socket, plus live `pg_hba_file_rules` and `pg_authid` verifier prefixes (`SCRAM-SHA-256$`).

| Role | Privileges | Timeouts | Databases |
| --- | --- | --- | --- |
| `<local-admin>` | Superuser (bootstrap/admin only) | Default | `all` |
| `opcorbit_app` | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`; app DB owner + `public` `USAGE, CREATE` | Default | `opcorbit_harness`, `opcorbit_harness_test` |
| `opcorbit_ctrl` | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`; `CONNECT` + `public` `USAGE` only (no `CREATE TABLE`) | `lock_timeout = '150ms'`, `statement_timeout = '500ms'` | `opcorbit_harness`, `opcorbit_harness_test` |

`REVOKE ALL ON DATABASE ... FROM PUBLIC` and `REVOKE CREATE ON SCHEMA public FROM PUBLIC` are enforced on both databases.

## 3. macOS Seatbelt (`G01`) & Dedicated OS Sandbox User (`_opcorbit_sandbox`)

- Under `(deny default)`, Homebrew Node 24 requires read-only `/opt/homebrew/{Cellar,opt,lib,etc/openssl@3}`, `/usr/lib`, `/System/Library`, `/Library/Preferences`, `/private/var/db`, and `/dev`.
- `(allow process-exec (literal "<realpath-of-node>"))` + `(deny process-fork)` + `(deny network*)` + explicit secret-path denials block child `fork`/`exec`, outbound TCP, loopback PG/HTTP, Unix sockets, `~/.config/opcorbit-harness/pg-dev.env`, and `~/.ssh` with `EPERM`.
- Until `_opcorbit_sandbox` exists, `scripts/local/health.sh` emits `SANDBOX_OS_USER=PENDING_SUDO` so Seatbelt-only isolation is never conflated with OS-user isolation.

Provision `_opcorbit_sandbox` once via interactive `sudo` (non-admin, hidden, `/usr/bin/false`, `/var/empty`, zero DB rights):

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

## 4. Quick Operational Commands

```bash
bash scripts/local/env-check.sh       # Audit host toolchain, PG18 & sandbox readiness
bash scripts/local/pg-bootstrap.sh    # Idempotently bootstrap / reconcile PG18 hardening
bash scripts/local/pg-verify-scram.sh # Positive/negative SCRAM-SHA-256 & pg_hba.conf audit
bash scripts/local/health.sh          # Full PG18 + live macOS Seatbelt G01 isolation probe
```

## 5. Clean Rebuild Procedure (PostgreSQL 18 Reset)

```bash
brew services stop postgresql@18
rm -rf /opt/homebrew/var/postgresql@18
rm -f ~/.config/opcorbit-harness/pg-dev.env
bash scripts/local/pg-bootstrap.sh && bash scripts/local/pg-verify-scram.sh && bash scripts/local/health.sh
```
