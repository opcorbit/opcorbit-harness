# `@opcorbit/plane1-remote-and-push`

Physically isolated Plane 1 communication package (Apache-2.0) delivering two zero-conflict runtime foundations for OpcOrbit Harness:

1. **`R3-04` Tailscale Lightweight Cross-Machine Runner Protocol (`src/runner/`)**
   - `RemoteRunnerServer` + `RemoteRunnerCoordinator`
   - **Code-level Plane Isolation Hard Lock**: enforces `role === 'plane1_mac_runner'` and `plane === 'plane1'`; any dispatch attempt targeting `role: 'plane2_inference'` is rejected with `ERR_RUNNER_PLANE_ISOLATION_FORBIDDEN` on both coordinator and server.
   - **HMAC-SHA256 + Anti-Replay**: every endpoint (`/v1/runner/health`, `/v1/runner/dispatch`, `/v1/runner/events/:dispatchId`, `/v1/runner/abort/:dispatchId`, `/v1/runner/revoke`) verifies timestamp skew, constant-time HMAC-SHA256 signature, and single-use nonce.
   - **Detached Process Group & `<5s` C01 Abort**: launches workers in isolated POSIX process groups (`detached: true`), streams logs/exit via SSE, and escalates `SIGTERM -> SIGKILL` across `-pgid` with OS-verified 0-orphan proof.
   - **Conservative Heartbeat Recovery**: marks missed-heartbeat nodes/runs as `unverifiable` or `lost` and strictly forbids blind automatic re-dispatch (`ERR_RUNNER_CONSERVATIVE_RECOVERY_NO_AUTO_REDISPATCH`).

2. **`R2-04` iOS 30-Second Commute Remote ViewModel & Push Wake Gateway (`src/mobile/`)**
   - `MobilePushDispatcher` + pluggable `ExpoPushTransport` / `ApnsPushTransport` / `InMemoryPushTransport`
   - Deep-link builder/parser for `opcorbit://needs-you/:cardId`, `opcorbit://session/:sessionId`, and `opcorbit://run/:dispatchId`.
   - Default lock-screen privacy redaction, idempotent deduplication, burst coalescing, and immediate C01 push-token unregistration.
   - `CommuteRemoteStore`: framework-agnostic 3-Tab ViewModel (`needs_you` / `chat` / `runs`), accessibility guard constants (`MIN_TOUCH_TARGET_PT = 44`, `MIN_BODY_FONT_PT = 16`), F07 offline & post-reconnect target re-read hard lock, persisted server receipt gate, and atomic C01 clear-screen + push token purge.

## Verification

```bash
pnpm --dir packages/plane1-remote-and-push run typecheck
pnpm --dir packages/plane1-remote-and-push run test
```
