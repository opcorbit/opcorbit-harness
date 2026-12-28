# DESIGN.md — `OpcOrbit` UI/UX V6 Quiet v4 Contract

> Scoped design guardrails for all agents building or modifying UI under `src/ui/`, `src/client-runtime/`, `app/`, and `features/`. Grounded in UI/UX V6 (`review-v6-164`) Quiet v4 tokens and `docs/M0-SPEC.md`.

## 1. Visual Identity Defaults (Quiet v4)
- **Surface**: Default **clean white/light background** (`--bg: #FFFFFF`, `--chrome: #F7F8F9`, `--panel: #FBFBFC`, `--primary: #455BC4`), with native `prefers-color-scheme: dark` Quiet v4 parity tokens (`src/ui/theme/tokens.css`).
- **Audience**: Domestic China SME owners, finance, warehouse, and operations leads — prioritize 1-screen operational clarity, zero technical jargon soup, tabular numbers (`font-variant-numeric: tabular-nums`), and high-trust evidence provenance.
- **Brand Mark**: Reuse `public/mark.svg` (`OpcOrbit` symbol, light/dark blend parity).

## 2. Layout & Responsive Shell (`X3` · `US-001, US-004`)
- **Desktop 4-Pane Structure**: Left icon rail (`64px`, `--rail`), secondary navigation tree (`216px`, `--chrome`), primary content stage (`max-width: 940px` body with sticky masthead and action dock), and right inspector pane (`clamp(310px, 26vw, 420px)`, `--panel`).
- **Mobile Narrow Shell (`<= 650px` / `390×844` iPhone Safari)**: Collapses rail/tree/inspector into top menu drawer (`fly`), single-column content stage, inline `smallscreen` guardrails/refs, and sticky bottom action bar honoring `env(safe-area-inset-bottom)` with minimum `44px` tap targets.
- **Keyboard & Focus Restoration**: All interactive controls require visible `:focus-visible` rings (`2px solid var(--key)`), keyboard reachability, focus-mode escape, and restoration to the originating row/trigger after closing drawers or modals.

## 3. Non-Negotiable Governance & Safety UX Rules
- **Avoid Pill Soup**: Reserve high-contrast `--primary` for the single primary CTA per dock and semantic status tones (`--warn`, `--bad`, `--good`, `--info`) strictly for risk, revocation, verification, and approval gates.
- **Mandatory Internal Self-Use Mode Banner**: Whenever runtime mode is `byos_internal_self_use`, render the persistent top banner verbatim:
  `内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）`
  alongside explicit channel switch indicators for formal `BYOK` and `N1X (vLLM)`.
- **Explicit Confirmation & Revocation Hygiene**: Destructive, money-affecting, or cross-stage (`03→04`) actions require explicit human-in-the-loop confirmation with target, version, and scope summary. On `401`/revocation, immediately clear tenant/opportunity cache and screen contents (`clearAllOnRevocation()`).
- **Open Interaction Closure**: Track and close the 36 V6 open interaction items documented in `docs/ui-v6-open-interactions.md` before M4/M5 sign-off.
