# `@opcorbit/plane1-browser-ops`

Controlled browser automation engine built on local Playwright / CDP for OpcOrbit Web and `OpcOrbit Desktop` agents (`R1-09`).

## Architecture

- **10 Controlled Primitives (`BrowserOpsEngine`)**:
  1. `openUrl` — URL-policy-gated navigation with post-redirect re-validation and CAPTCHA pause detection.
  2. `click` — Element click with irreversible-action human confirmation gating.
  3. `fill` — Form field fill with automatic password/sensitive value redaction (`[REDACTED]`).
  4. `type` — Sequential typing (`pressSequentially`) with automatic redaction.
  5. `waitFor` — Selector state or page load state synchronization.
  6. `snapshot` — Bounded interactive accessibility/DOM snapshot preventing context bloat.
  7. `screenshotViewport` — Real PNG viewport capture to disk with dimensions, byte length, SHA-256 digest, and preview metadata.
  8. `screenshotFullPage` — Real full-page PNG capture to disk with SHA-256 digest.
  9. `previewState` — Right-hand drawer polling/SSE hydration snapshot (URL, title, latest screenshot, console errors, network failures, latest 20 redacted actions).
  10. `closeSession` — Full `page`/`context`/`browser` teardown and transient state cleanup to prevent zombie Chromium instances.

- **Security Guardrails (`BrowserActionGuard`)**:
  - Default-allows `http://127.0.0.1:*` and `http://localhost:*` plus explicitly configured `allowedDomains`.
  - Blocks `file://`, `javascript:`, `data:`, cloud metadata endpoints (`169.254.169.254`), and unapproved private/CGNAT ranges.
  - Hard-blocks irreversible actions (external non-localhost `submit`/pay/delete/publish/confirm controls or `risk: 'irreversible'`) without a valid, single-use, server-signed `humanConfirmationReceipt`, returning `NEEDS_HUMAN_CONFIRMATION` with a real pre-action PNG screenshot.
  - Immediately pauses automation and returns `CAPTCHA_HUMAN_TAKEOVER_REQUIRED` if a CAPTCHA or anti-bot gate is detected (no automated bypass).
  - Redacts `input[type="password"]` and sensitive field values to `[REDACTED]` across receipts, action traces, snapshots, and events.

- **Agent Tools & Drawer Event Bus**:
  - `BROWSER_OPS_TOOL_DEFINITIONS` / `getBrowserOpsToolDefinitions()` export JSON Schema definitions for all 10 primitives.
  - `createBrowserOpsToolExecutor(engine)` validates arguments with Zod 4 and dispatches to `BrowserOpsEngine`.
  - `BrowserOpsEventEmitter` streams sanitized navigation, action, screenshot, and confirmation events for right-hand drawers (including SSE chunk formatting via `formatSseChunk`).

## Verification

```bash
pnpm exec tsc -p packages/plane1-browser-ops/tsconfig.json --noEmit
pnpm exec vitest run --config packages/plane1-browser-ops/vitest.config.ts
```

## License

Apache-2.0
