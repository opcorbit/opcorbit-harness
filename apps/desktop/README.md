# OpcOrbit Desktop (`apps/desktop/`)

Self-contained **Tauri 2 + Vite + React 19** native macOS client for `OpcOrbit Harness` (`W2-M1`, Quiet v4 V6 4-Pane shell, `F04` + `F05` security acceptance).

## Zero-Conflict Isolation
- Standalone `apps/desktop/package.json` and `apps/desktop/src-tauri/Cargo.toml`.
- Never mutates root `package.json` or root `pnpm-lock.yaml`.
- Strictly minimal Tauri 2 capability host (`capabilities/default.json`): ONLY `main` window and 3 allowlisted commands (`save_verified_artifact`, `reopen_and_verify_artifact`, `inspect_capabilities`). Zero `shell` plugin, zero unrestricted `fs` plugin.

## Commands (Node 24 + `pnpm@10.33.3`)

```bash
export PATH="/opt/homebrew/opt/node@24/bin:$HOME/.cargo/bin:$PATH"
cd apps/desktop
corepack pnpm@10.33.3 install
corepack pnpm@10.33.3 test
corepack pnpm@10.33.3 build
(cd src-tauri && cargo test)
corepack pnpm@10.33.3 tauri:build
```
