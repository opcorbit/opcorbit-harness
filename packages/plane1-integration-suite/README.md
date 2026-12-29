# `@opcorbit/plane1-integration-suite`

Cross-package real end-to-end integration & anti-fake-green verification suite across all 6 physically isolated Wave 1 Plane 1 packages:

1. `W1-A × W1-B`: `QuotaVelocityGuard` + `SerialBucketMutex` (`3p`) + `SessionFenceRegistry` + POSIX `terminateProcessGroup` (`<5s`, 0 orphans) + `DoubleEscDetector` + `ByosDriverRegistry` (`agy`, `codex`, `grok-4.7` zero-spawn whitelist).
2. `W1-C × W1-E`: Real Git worktree diff extraction (`DiffFile[]`) passed directly into `DiffReviewDrawerTab` (100% structural type compatibility) -> line annotations -> `buildWorkerFixPrompt`.
3. `W1-D × W1-E × W1-F`: Real Playwright Chromium + `node:http` screenshot capture (PNG magic + distinct SHA-256) -> `BrowserOpsDrawerTab` -> irreversible `Submit/Pay` block -> `DecisionCardService` (`markRead` never green -> two-stage `submitDecision` -> `serverReceiptId`) -> single-use HMAC receipt release & replay rejection.
4. `R4-01`: Full-repo physical isolation CLI scan (`packages/plane1-isolation-and-bots/src/cli/verify-plane-isolation.ts`) over real Plane 2 directories (`app/`, `features/`, `src/`, `contracts/`, `apps/mobile/`, `apps/desktop/`, `package.json`).
5. `W1-F × W1-E`: Parallel multi-model blind review (`OrchestrationEngine`) `dossierSha8` mismatch interception & consistent match -> `CrossSessionSearchService` -> `BlindReviewCompareView`.

## Commands

```bash
pnpm run typecheck
pnpm run test
```
