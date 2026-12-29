# `@opcorbit/plane1-cockpit-ui`

Shared Plane 1 **Three-Zone Single-Focus Cockpit** UI component library for **OpcOrbit Web (`app/`)** and **OpcOrbit Desktop (`apps/desktop/`, Tauri 2)**.

## Design & Safety Guarantees
- **Clean Neutral Styling (`shadcn/ui` neutral parity)**: Zero gradients/glassmorphism fluff; ships standalone CSS (`./styles.css`) with zero-flicker system dark mode and explicit `[data-p1-theme="light" | "dark"]`.
- **Zero Synthetic Data & Zero Fake Approvals**: Every entity and action flows strictly through `CockpitAdapter`. Approval badges enforce four distinct states (`read` / `pending_verify` / `approved_persisted` / `revoked`), turning green ONLY when backed by a verified server persistence receipt (`receiptId`, `persistedAt`, `serverVerified: true`).
- **Non-Scrolling BYOS Boundary Banner**: The verbatim 54-character `BYOS_INTERNAL_SELF_USE_NOTICE` stays pinned in an independent top container across 2000px scrolling, narrow viewports, and focus mode.
- **Muscle-Memory Shortcuts**: `⌘K/Ctrl+K`, `⌘1–5/Ctrl+1–5`, `⌘N/Ctrl+N`, `⌘D/Ctrl+D`, `⌘J/Ctrl+J`, `⌘I/Ctrl+I`, and double-`Esc` (`<=600ms`) active turn abort with IME and key-repeat protection.

## Mounting in Web (`app/`) and Desktop (`apps/desktop/`)

1. Import the stylesheet once in your app entry:
   ```ts
   import '@opcorbit/plane1-cockpit-ui/styles.css';
   ```
2. Render `<Plane1CockpitShell />` with real backend state and a `CockpitAdapter` implementation:
   ```tsx
   import {
     Plane1CockpitShell,
     type CockpitAdapter,
     type Plane1CockpitShellProps,
   } from '@opcorbit/plane1-cockpit-ui';
   ```
3. Optional Wave 1 lightweight MIT adapters (`integrations` prop):
   - `@xterm/xterm` -> `integrations.terminal` (`TerminalMountAdapter`)
   - `shiki` -> `integrations.syntaxHighlighter` (`SyntaxHighlighterAdapter`)
   - `sonner` -> `integrations.toast` (`ToastAdapter`)
   - `@tanstack/react-virtual` -> `integrations.virtualList` (`VirtualListAdapter`)

## Standalone Verification
```bash
pnpm --dir packages/plane1-cockpit-ui run typecheck
pnpm --dir packages/plane1-cockpit-ui test
```
