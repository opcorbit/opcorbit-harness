# `@opcorbit/plane1-runtime-guard`

Physically isolated Plane 1 runtime safety and quota control-plane package for OpcOrbit Harness (`R1-04` + `R1-05`).

## Capabilities

1. **`R1-04` Native Quota & Velocity Valve (`QuotaVelocityGuard`, `SerialBucketMutex`, CLI Collectors)**
   - Native collectors & parsers for `agy usage --json` (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`), `grok usage`, and `codex` quota outputs with graceful timeout/unavailable degradation.
   - Dual-valve enforcement:
     - **90% hard cap valve**: blocks new dispatches whenever any target bucket reaches `usedPercent >= 90`.
     - **`+15pp` velocity valve**: blocks dispatches exceeding expected window pace or recent sample slope by `>= +15pp`, surfacing explicit cross-family overflow recommendations (`silentDowngradePermitted: false`, `requiresExplicitConfirmation: true`).
   - **`3p` strict serial mutex (`SerialBucketMutex`)**: enforces concurrency cap = 1 with explicit FIFO queueing or fast contention rejection including active occupant `holderId`.
   - **`QuotaTrafficLightSnapshot`**: green/yellow/red traffic light, per-bucket usage & reset timestamps, lock state, and real-time alert summaries for cockpit left-sidebar bottom rendering.

2. **`R1-05a` Single-Track Permission Enforcer (`PermissionSingleTrackEnforcer`)**
   - Prevents double-approval deadlock by forbidding outer `Needs you` approval card wrapping when a subprocess runs in controlled non-interactive mode (`read-only`, `workspace-write`, `--sandbox`, etc.).
   - Detects unexpected interactive prompts across chunk boundaries on stdout/stderr, triggers safe abort, and raises `UnexpectedInteractivePromptError`.

3. **`R1-05b` C01 POSIX Process-Group Kill + `session_fence` + `StallReaper` (`ProcessGroupSupervisor`, `SessionFenceRegistry`, `StallReaper`, `DoubleEscDetector`)**
   - Spawns managed BYOS subprocesses in isolated POSIX process groups (`detached: true`).
   - On C01 revocation or double-`Esc` abort: atomically writes a durable `SessionFenceRecord`, sends `SIGTERM` to `-pgid`, escalates to `SIGKILL` after grace period, and confirms zero surviving orphans (`ESRCH`) within `<= 5000ms`.
   - `SessionFenceRegistry` permanently blocks `resume` of any fenced `sessionId` with `ERR_SESSION_FENCED`.
   - `StallReaper` monitors stdout/stderr/heartbeat idle timeouts, kills stalled process groups, fences sessions, and deterministically releases held `3p` locks without handle leaks.

## Verification

```bash
cd packages/plane1-runtime-guard
pnpm run typecheck
pnpm run test
```
