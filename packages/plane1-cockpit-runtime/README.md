# `@opcorbit/plane1-cockpit-runtime`

Live HTTP/SSE Runtime Server (`Plane1RuntimeServer`), real browser client adapter (`HttpCockpitAdapter`), and zero-friction React host mount (`Plane1ThinHostApp`) unifying all 8 physically isolated OpcOrbit Plane 1 packages.

## Security & Plane Isolation Invariants
- Binds strictly to loopback (`127.0.0.1` / `localhost`) by default.
- Enforces `Origin` / `Sec-Fetch-Site` + constant-time `x-opcorbit-session-token` verification on all write endpoints (`POST`/`PUT`/`PATCH`/`DELETE`).
- Zero Plane 2 imports (`R4-01` clean).
- Zero optimistic green states and zero client-side receipt minting: `Needs you` decisions turn green only after server-persisted `serverReceiptId` confirmation.
- `POST /api/plane1/runner/dispatch` enforces both `assertPlane1DispatchAllowed` (`plane2_inference` forbidden) and `meetsContainmentPolicy(actual, requiredContainmentLevel)` fail-closed before network dispatch.

## 3-Step Mounting Checklist (After Wave 0 PR #1 Merges)
1. **Web (`app/`)**: Mount `Plane1RuntimeServer` (or reverse-proxy `/api/plane1/*` to loopback `Plane1RuntimeServer`) and render `<Plane1ThinHostApp config={bootstrapConfig} />` importing `@opcorbit/plane1-cockpit-ui/styles.css`.
2. **Desktop (`apps/desktop/`, Tauri 2)**: Start loopback `Plane1RuntimeServer` as a local sidecar on `127.0.0.1:<ephemeralPort>` passing `allowedOrigins: ['tauri://localhost', 'http://tauri.localhost']` and inject `{ apiBaseUrl, sessionToken }` via Tauri IPC into `<Plane1ThinHostApp />`.
3. **Verify**: Confirm top 54-char BYOS banner, 5-bot fleet, live quota traffic lights, two-stage `Needs you` persistence across reload, Git Diff drawer + line annotations, and Browser Ops live PNG capture.
