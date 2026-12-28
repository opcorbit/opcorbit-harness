# OpcOrbit Mobile (`apps/mobile`) — React Native + Expo Router

Native iOS/Mobile workspace for **OpcOrbit Harness** implementing **Quiet v4** mobile design tokens, **BYOS Internal Self-Use** explicit re-auth guardrails, and **`F07`** hard mobile verification controls.

## Toolchain Discipline
Always run with **Node 24** and **`pnpm@10.33.3`** inside `apps/mobile/` (completely self-contained, zero root lockfile overlap):

```bash
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
cd apps/mobile
corepack pnpm@10.33.3 install --ignore-workspace
```

## Verification Commands
```bash
# TypeScript strict typecheck
corepack pnpm@10.33.3 run typecheck

# F07 guardrails & API contract unit tests
corepack pnpm@10.33.3 run test

# Metro native iOS JS bundle export (Hermes / iOS target)
corepack pnpm@10.33.3 run export:ios
```

## iOS Simulator Launch (`local-workstation`)
1. Boot your target iOS Simulator (for example via `xcrun simctl list devices` and `xcrun simctl boot <SIMULATOR_UDID>`):
   ```bash
   xcrun simctl boot <SIMULATOR_UDID>
   ```
2. Start Metro on LAN/loopback and open in Expo Go on the booted Simulator:
   ```bash
   cd apps/mobile
   npx expo start --ios --port 8081
   ```
3. Deep links supported by Expo Router inside Expo Go:
   - Today Workspace: `exp://127.0.0.1:8081/--/today`
   - 03 Opportunity Verification Detail: `exp://127.0.0.1:8081/--/opportunities/opp_alpha_001`
   - Main Assistant: `exp://127.0.0.1:8081/--/assistant`
   - F07 Offline Approval Guard Verification: `exp://127.0.0.1:8081/--/today?offline=1`

## Physical iPhone LAN Verification Guide
Ensure your iPhone and `local-workstation` (`<LAN_HOST>`, e.g. `198.51.100.25`) are on the same Wi-Fi LAN:

1. Install **Expo Go** (SDK 58 compatible) from the iOS App Store on your iPhone.
2. On `local-workstation`, launch the Metro LAN server:
   ```bash
   export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
   cd apps/mobile
   REACT_NATIVE_PACKAGER_HOSTNAME=<LAN_HOST> corepack pnpm@10.33.3 run start:lan
   ```
3. Scan the terminal QR code with the iPhone Camera app, or open Safari / Expo Go directly at:
   - **Expo Go LAN URL**: `exp://<LAN_HOST>:8081`
4. Inside the app, tap the top-right actor pill -> **独立身份登录与服务端配置** to configure the backend API origin (or set `EXPO_PUBLIC_BACKEND_URL`):
   - **LAN Backend (configurable)**: `https://<BACKEND_LAN_HOST>:3000`
   - **Local Simulator / Dev Loopback (default)**: `http://127.0.0.1:3000`

## F07 Implemented Controls
- **Safe Area & Keyboard Avoidance**: `SafeAreaProvider`, `SafeAreaView`, `useSafeAreaInsets`, and `KeyboardAvoidingView` on all form/chat surfaces with `>= 44pt` tap targets.
- **Offline Approval Guard (`src/runtime/offline-guard.ts`)**: Hard-disables ALL approval, release, and submit actions offline with verbatim banner `离线状态禁止审批，恢复网络后按服务端当前版本重读`, zero fake local receipts, and mandatory post-reconnect server `version` & `controlEpoch` re-read before re-enabling.
- **Background/Foreground Resume (`src/runtime/lifecycle.ts`)**: Automatically re-fetches current `version` & `controlEpoch` on resume; wipes `ScopedCacheStore` and clears views immediately on `401` or revocation.
- **Denied System Permission Degradation (`src/runtime/permissions.ts`)**: Denying notifications, microphone, camera, or file save returns structured non-blocking fallback notices and never crashes core flows.
