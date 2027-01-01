# OpcOrbit Harness (`opcorbit-harness`)

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-24.x-339933.svg)](package.json)
[![pnpm](https://img.shields.io/badge/pnpm-10.33.3-F69220.svg)](package.json)

**OpcOrbit Harness** 是一套面向中小企业的全栈 TypeScript 可控 AI 执行与治理底座（`Next.js 16` + `React 19` + `Zod 4` + `Drizzle ORM 0.45` + `PostgreSQL 18` + `Vercel AI SDK 7` + `Tauri 2` Mac 客户端）。以 **OS 硬沙箱（`G01`）、供应商原文采集与一次性票据（`G02`）、事件循环外即时撤权（`C01`）、未知账务 `manual_closed`（`C02`）、统一 `404` 防侧信道（`G05`）、摘要绑定审批与职责分离（`G06`）** 为核心安全不变量。

- **唯一 UI 定稿基线**：**`WB1230`**（`app/cockpit/` + `features/*/wb30/`），单源设计 Token 位于 [contracts/design-tokens.ts](contracts/design-tokens.ts)。
- **工程导航与治理**：[AGENTS.md](AGENTS.md) · [Engineering OS](docs/engineering-os.md) · [90-Day Bets](BETS.md)

## 快速启动（Node 24 + `pnpm@10.33.3`）

```bash
pnpm install --frozen-lockfile
pnpm --dir apps/desktop install --frozen-lockfile

bash scripts/init.sh
pnpm run check:docs && pnpm run verify:commercial-isolation
pnpm run typecheck && pnpm run typecheck:commercial
pnpm run test:contracts && pnpm test
pnpm run build
```

可选本地 PostgreSQL 18（`scram-sha-256`）与 Seatbelt 沙箱校验见 [docs/setup/macos-local-setup.md](docs/setup/macos-local-setup.md)：

```bash
cp .env.example .env   # 切勿提交 .env
bash scripts/local/pg-bootstrap.sh && bash scripts/local/pg-verify-scram.sh && bash scripts/local/health.sh
pnpm run dev
```

## 三通道执行边界（禁止静默回退）

1. **企业 BYOK（`byok` · `src/ai/provider-api/`）**：正式对外/企业通道，全量原始响应采集（`G02`）、同步 `Atomics.load` 撤权（`C01`）与精确计费预扣（`C02`）。
2. **私有 N1X vLLM（`n1x_vllm` · `src/ai/vllm/`）**：正式私有/离线通道，仅允许回环或私网端点，断网即 `fail-closed`（零云端回退）。
3. **BYOS 内部自用（`byos_internal_self_use`）**：仅限本机回环（`127.0.0.1`）自用，**对外客户交付硬阻断**，所有界面与审计必须原样携带 [contracts/identity.ts](contracts/identity.ts) 定义的 54 字 `INTERNAL_SELF_USE_NOTICE`：
   - **Plane 1 自用面（`packages/plane1-byos-drivers/`）**：面向本机 Mac / Cockpit 内部自用的官方本地订阅客户端活驱动层。
   - **Plane 2 商业隔离面（`src/delegation/`）**：商业主应用内 `src/delegation/codex/` 保持严格沙箱，商业面 `src/delegation/agy/` 保持受限 `fail-closed`（`AGY_STRICT_SANDBOX_DISABLED`）。

## 目录结构（双平面物理隔离）

- `app/cockpit/` & `features/*/wb30/` — **Plane 1** `WB1230` 统一工作台 UI 基线
- `packages/plane1-*` — **Plane 1** 物理隔离自用运行时、UI、BYOS 驱动与隔离校验包（`R4-01` 守卫）
- `apps/desktop/` — **Plane 1** `Tauri 2` + `Vite` + `React 19` Mac 原生客户端（`apps/mobile/` 已冻结）
- `app/(auth)/`, `app/(workspace)/`, `app/api/v1/` — **Plane 2** 商业合规路由与 API
- `src/` — **Plane 2** 鉴权策略、事件循环外控制面（`control-plane/`）、沙箱 Worker、模型出站与业务领域
- `contracts/` & `db/` — Zod 4 冻结共享契约、Drizzle 0.45 Schema、PG18 迁移与双连接池
- `eval/` & `fixtures/v1/` — 合成双商机夹具、Promptfoo 运行器与 RC8 统计引擎
- `tests/` & `work/` — 契约/隔离/故障/恢复/E2E 测试与 L2 硬化工作项（`work/wb1230-workbench/`）
- `docs/` — 精简治理与本地环境文档（[docs/engineering-os.md](docs/engineering-os.md)、[docs/setup/macos-local-setup.md](docs/setup/macos-local-setup.md)）

## 安全、贡献与许可证

- 安全漏洞私密披露：[SECURITY.md](SECURITY.md)（`security@opcorbit.com`）
- 贡献与门禁规范：[CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md)
- 开源许可证：Apache License 2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
