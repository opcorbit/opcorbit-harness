# OpcOrbit Harness (`opcorbit-harness`)

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node-24.x-339933.svg)](./package.json)
[![pnpm](https://img.shields.io/badge/pnpm-10.33.3-F69220.svg)](./package.json)

**OpcOrbit Harness** 是一套面向中小企业的全栈 TypeScript 可控 AI 执行与治理底座（Full-Stack TypeScript AI Execution & Governance Harness），以 **默认最小权限、不可伪造审计证据、事件循环外即时撤权、逐次取交集授权** 为核心设计原则，覆盖 Web、原生桌面（Tauri 2）、原生移动（React Native / Expo Router）与受限本地 CLI 四端形态。

> **English Summary**: **OpcOrbit Harness** is an open-source, security-first Full-Stack TypeScript AI execution and governance harness (`Next.js 16` + `React 19` + `Zod 4` + `Drizzle ORM 0.45` + `PostgreSQL 18` + `Vercel AI SDK 7`). It enforces OS-level sandboxing (`G01`), pre-parse raw provider payload capture (`G02`), an out-of-event-loop revocation control plane (`C01`), responsible-person unknown-cost closure (`C02`), uniform `404` side-channel prevention (`G05`), and digest-bound release approval with separation of duties (`G06`).

---

## 核心架构与六大 RC8 安全不变量 (Core Architecture & 6 RC8 Invariants)

架构基线锁定在 `v1.10 RC8` + Round 2 Patch-1/Patch-2 + UI/UX V6 Quiet v4（完整规格见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) 与 [docs/M0-SPEC.md](./docs/M0-SPEC.md)）：

| 编号 | 安全与治理不变量 | 工程实现要点 |
| --- | --- | --- |
| **`G01`** | **每次运行独立 OS 硬沙箱与 PG `scram-sha-256`** | `macOS Seatbelt` / `Linux seccomp-bpf + cgroup v2 + PR_SET_PDEATHSIG` / `Windows Job Object + AppContainer`；默认 `deny-all` 网络（含 loopback 与 Unix socket）、初始化后禁 `fork/exec`；PostgreSQL 18 禁用 `trust`/`peer`，执行器账号严禁进入 `pg_hba.conf`。 |
| **`G02`** | **供应商原文采集与不可变一次性票据** | 在 SDK 解析前采集原始响应（BYOK 原始 SSE 字节 / N1X vLLM 显式 `tool-parser` 边界 / Gemini 规范化摘要），拦截重复键、截断、错序、嵌套换工具、换参与双消费；所有工具调用绑定不可变一次性票据。 |
| **`C01`** | **事件循环外即时撤权控制面 (`P-ctrl`)** | 独立 `/control/v1/revoke` 入口（隔离 loopback / Unix socket，不与主 `/api/v1` 争抢事件循环）、专用短事务 PG 连接池（`opcorbit_ctrl` + `lock_timeout`）、追加式 `control_epochs`、分区 `SharedArrayBuffer`/`Atomics` 与心跳超时 `fail-closed`；最底层出站写前同步 `Atomics.load`。 |
| **`C02`** | **未知账务 `manual_closed` 终态与部分解冻** | 远端超时或断连永不视为停止确认；仅授权负责人可签署风险声明与未知费用上限转入 `manual_closed`，禁用预扣自动释放（须对账核销），永久禁止重发票据，同时允许无依赖兄弟分支部分解冻。 |
| **`G05`** | **双真相防侧信道与统一 `404`** | 后端全量失效与前端授权投影分离；SSE 进度计数严格按调用方授权范围计算；未授权与不存在资源返回字节级一致的 `404 Not Found`。 |
| **`G06`** | **摘要绑定 `releaseId` 与 SME 职责分离 (SoD)** | `03 → 04` 交接按三项核准字段摘要签发不可伪造 `releaseId`，下游只读不可越权扩面；默认强制审批人与复核人分离，小团队单人模式须显式开启并留痕两段独立确认。 |

---

## 四端能力矩阵 (4-Surface Capability Matrix)

| 端形态 | 目录与技术栈 | 核心能力与安全边界 |
| --- | --- | --- |
| **Web 工作台** | `app/`, `features/`, `src/` (`Next.js 16` + `React 19` + `Quiet v4`) | 4 栏桌面与窄屏移动布局、今日工作台、03 商机查证、主对话/模型切换、04 交付与重开字节校验、看板与盲审、用量账本、收件箱投影及管理后台。 |
| **Desktop 桌面端** | `apps/desktop/` (`Tauri 2` + `Vite` + `React 19`) | 收敛 CSP（无通配符 / 无 `unsafe-inline` / 无 `unsafe-eval`）、禁用通用 Shell 与无限制 FS、受控沙箱导出目录写盘与重开 SHA-256 逐字节校验（`F04`/`F05`）、同源 Bearer 边界保护。 |
| **Mobile 移动端** | `apps/mobile/` (`React Native` + `Expo Router`) | Safe Area 与键盘避让、`F07` 离线硬拦截审批（`离线状态禁止审批，恢复网络后按服务端当前版本重读`、零本地假回执）、前后台切换重读 `version`/`controlEpoch`、`401`/撤权即时清屏清缓存。 |
| **CLI 与服务端脚本** | `scripts/`, `src/delegation/`, `src/worker/` | 双入口分流代理 `scripts/start-serving.mjs`、本机 BYOS 启停脚本 `scripts/start-byos-local.mjs`、PostgreSQL 18 强化引导与 SCRAM 核验脚本、OS 逃逸探针与 RC8 统计批量引擎。 |

---

## 5 分钟本地快速启动 (5-Minute Quick Start)

### 前置依赖 (Prerequisites)
- **Node.js**: `24.x` (`>=24.0.0 <25.0.0`)
- **pnpm**: `10.33.3`（严禁使用 `pnpm 9` 改写锁文件）
- **PostgreSQL 18**（可选，用于活库模式；无库模式下核心单测与契约测试可直接运行）
- **gitleaks**（推送前必跑零密钥门禁）

### 1. 安装依赖与环境自检
```bash
pnpm install --frozen-lockfile
pnpm --dir apps/desktop install --frozen-lockfile
pnpm --dir apps/mobile install --frozen-lockfile

# 基线检查与文档注册表校验
bash scripts/init.sh
pnpm run check:docs
```

### 2. 运行类型检查、测试与生产构建
```bash
# 三端严格 TypeScript 检查
pnpm run typecheck
pnpm --dir apps/desktop exec tsc --noEmit
pnpm --dir apps/mobile exec tsc --noEmit

# 运行单元测试（Root / Desktop / Mobile）
pnpm run test
pnpm --dir apps/desktop run test
pnpm --dir apps/mobile run test

# Next.js 生产构建
pnpm run build
```

### 3. （可选）启用本地 PostgreSQL 18 (`scram-sha-256`) 活库模式
参考 [docs/setup/macos-local-setup.md](./docs/setup/macos-local-setup.md)：
```bash
bash scripts/local/pg-bootstrap.sh
bash scripts/local/pg-verify-scram.sh
bash scripts/local/health.sh
```

### 4. 启动本地服务
```bash
# 复制环境变量模板（切勿提交 .env）
cp .env.example .env

# 启动 Next.js 开发服务或边缘鉴权分流代理
pnpm run dev
# 或生产构建后启动：
# pnpm run start
```

---

## 执行通道边界：BYOS 内部自用 vs 企业 BYOK / 私有 vLLM

OpcOrbit Harness 严格区分三类模型执行通道，**禁止任何形式的静默降级或跨通道自动回退**：

1. **企业 BYOK (`byok` · `src/ai/provider-api/`) — 正式对外/企业通道**
   - 经由主应用 TypeScript 统一出站，完整采集供应商原始响应字节（`G02`）、签发一次性票据、执行写前 `Atomics.load` 撤权检查（`C01`）与精确计费预扣（`C02`）。
2. **私有化 N1X vLLM (`n1x_vllm` · `src/ai/vllm/`) — 正式私有/离线通道**
   - 仅允许回环或受控私网端点，强制校验服务侧 `tool-parser` 边界，断网即 `fail-closed`（零云端回退）。
3. **BYOS 内部自用模式 (`byos_internal_self_use` · `src/delegation/`) — 仅限本机自用，严禁对外交付**
   - **仅严格 `codex` 沙箱可执行**：在零放宽安全策略下，仅官方 `codex` CLI 可在受控 macOS Seatbelt + 代理白名单 + 环境变量脱敏沙箱中运行；`agy` 自动执行保持 `fail-closed`（`AGY_STRICT_SANDBOX_DISABLED`，0 子进程拉起）。
   - **仅允许本机回环绑定**：开启 BYOS 时强制绑定 `127.0.0.1`，拒绝非回环监听。
   - **强制 UI 与审计提示**：所有界面与审计事件必须原样记录：
     > `内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）`
   - **对外客户交付硬阻断**：`externalCustomerDeliveryBlocked: true`，对外商业交付必须切换至正式企业 **BYOK** 或私有 **N1X vLLM** 通道。

---

## 目录结构 (Flat Zero-Overlap Layout)

- `contracts/` — 冻结的 Zod 4 共享契约（身份、执行模式、`Executor.run` IPC、HTTP/SSE、RC8 统计引擎）
- `db/` — Drizzle ORM 0.45 表结构（`db/schema/`）、PostgreSQL 18 SQL 迁移（`db/migrations/`）、应用/控制双连接池（`db/pools.ts`）
- `app/` — Next.js 16 App Router（`app/api/v1/`、`app/(auth)/`、`app/(workspace)/`）
- `src/` — 策略鉴权、事件循环外撤权控制面、命令/租约/沙箱 Worker、模型出站与计量、业务领域、不可变制品库与 Quiet v4 主题
- `features/` — V6 功能切片（`shell`, `today`, `opportunity`, `assignment`, `deliverables`, `administration`, `workboard`, `usage`, `inbox`）
- `apps/desktop/` — Tauri 2 + Vite + React 19 原生桌面客户端
- `apps/mobile/` — React Native + Expo Router 原生移动客户端
- `fixtures/v1/` & `eval/` — 合成双商机 A/B 夹具、Promptfoo 评测运行器与离线 `x-eval` / RC8 统计引擎
- `tests/` — 契约、HTTP、多租户/沙箱隔离、故障注入、恢复、设备及 Playwright E2E 测试套件
- `docs/` — 架构基线、M0 规格、执行计划与环境引导（入口：[docs/index.md](./docs/index.md)）

---

## 安全、贡献与许可证 (Security, Contributing & License)

- **安全策略与漏洞披露**：请阅读 [SECURITY.md](./SECURITY.md)，安全漏洞请私密发送至 `security@opcorbit.com`。
- **贡献指南**：请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [AGENTS.md](./AGENTS.md)。
- **开源许可证**：本项目采用 **Apache License 2.0** 协议开源，详见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
