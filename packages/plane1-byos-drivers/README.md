# `@opcorbit/plane1-byos-drivers`

Physically isolated Plane 1 BYOS Three-Engine Driver package (`agy`, `codex` dual-mode, `grok-4.7` strict whitelist) with protocol contract tests and fail-closed circuit breaker (`R1-01`, `R1-02`, `R1-03`, `R1-07`).

## Capabilities

- **Zero Runtime Dependencies**: Pure Node.js 24 built-ins + TypeScript strict mode (`ESM`).
- **R1-01 `AgyByosDriver`**:
  - Supports both `stream-json` NDJSON and `acp --stdio --sandbox --process-per-session` JSON-RPC 2.0 modes.
  - Supports `gemini-4-neon` (`high`/`xhigh`, `bucket: 'google_primary'`) and `claude-opus-5-5` (`high`, `bucket: '3p'` with explicit serial-lock constraint & injectable `BucketConcurrencyLock`).
  - Fail-closed W0-A authorization verification (`ChannelAuthToken` + `ChannelPolicyDecision` checking `allowedProvider`, `policyEpoch`, `controlEpoch`, `switchModelVerified`, role, and expiration before spawn).
- **R1-02 `CodexByosDriver`**:
  - Dual sandbox modes: `read-only` audit/blind-review and isolated Git worktree `workspace-write`.
  - Pre-spawn filesystem verification rejects non-worktree directories, primary repository checkouts, and protected `main`/`master` branches (`ERR_CODEX_WORKTREE_REQUIRED` / `ERR_CODEX_MAIN_WORKSPACE_WRITE_FORBIDDEN`).
  - Full `codex exec resume <sessionId>` continuity and structured JSONL streaming (`text_delta`, `reasoning_delta`, `tool_call`, `tool_result`, `command_output`, `usage`, `turn_completed`).
- **R1-03 `GrokByosDriver`**:
  - Runs `grok -p --output-format stream-json [-r <sessionId>] --model <allowed>`.
  - Code-level hard whitelist defaulting exclusively to `grok-4.7`. Blocks any third-party model (`claude-*`, `gpt-*`, `gemini-*`, unknown IDs) and any `extraArgs` `--model`/`-m` override BEFORE spawn with `ERR_GROK_MODEL_FORBIDDEN` and structured rejection logs.
- **R1-07 `DriverCircuitBreaker` & `ByosDriverRegistry`**:
  - Pinned SemVer ranges (`DEFAULT_CLI_VERSION_SPECS`) for all three CLIs.
  - Trips automatically on consecutive protocol contract failures or version/protocol drift, emitting structured critical alerts and explicit fallback decisions carrying mandatory `fallbackReason` and `explicitDowngradeNotice` (silent downgrade strictly forbidden).
  - Zero-coupling injectable interfaces for `packages/plane1-runtime-guard` (`SessionFence`, `ProcessGroupController`).

## Commands

```bash
pnpm run typecheck
pnpm run test
```
