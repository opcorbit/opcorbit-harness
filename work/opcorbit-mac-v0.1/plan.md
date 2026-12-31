<!--
  In-repo sanitized mirror synced at Gate 1 (Role I).
  Local machine absolute paths have been replaced with logical references.
  External authoritative source: external-lock://architect/opcorbit-mac-v0.1/plan.md
  External authoritative SHA-256: 6fa4e0cefa82202774f46804f62ac58427859ee4d5427220b12bd9a84bcbc532
  NOTE: Do NOT embed this mirror file self-SHA-256 here (avoids self-referential hash cycle);
  both external and in-repo hashes are indexed in work/cross-platform-v0.1/hash-index.json.
-->
# Architecture & Engineering Plan · OpcOrbit Desktop（macOS 客户端一期离线体验预览与统一架构硬化）

- **文档角色**：`Plan` 阶段权威工程蓝图（`plan.md` · 6 段落契约 · **`v1.2`** · 基于 R2 `PASS` 版 `v1.1@5d2c670e` [已闭环 R1 `5 P0 + 6 P1 + 5 P2`，R2 `0 P0`]，按 Zane `2026-12-31 18:28 CST` 明确指示仅增量追加强制阻塞型 UI & UX 真机对标验收门禁 **`INV-13` / `E17`**，其余 ADR、契约与安全红线零变动）
- **日期**：2026-12-31（Asia/Shanghai）
- **作者**：`bot:Architect`（只读架构与工程 OS 把关官；未改动任何代码仓或他 Bot 文件）
- **关联工作项**：Architect `Item 137` ← Product `Item 134`（锁版 `v1.3`）← CoS `Item 136`（Zane Q2 硬止损批复）｜ 前置复用 CoS `Item 130`（`OOH-WB1230-BE`）
- **命中通道**：**通道 2 · `Spec & Evals-Driven`（1→10 硬化）**（触发依据：跨 6 大模块、涉及双认证域收口、C3 凭据隔离、唯一 F05 CSP 差异承载任意脚本微卡片、单事务 `p1tkt.v2` 与双库持久化、以及与在途 `wb30-be` 合流，无法免契约直通）
- **风险档位**：**严格档（Strict）**
- **当前授权状态**：**未授权开工写码 / 未开 PR / 未向 CoS 派单**（待完成 R2 外循环终审 [硬上限 2 轮止损] 并呈报 Zane 确认架构取舍，再按 `6+2` 字段契约 `handoff` 交 `bot:Orca's CoS` 排重路由 `bot:Engineer`）

> **TL;DR**：本蓝图在 **100% 保留 Product `v1.3` 业务意图、9 条已拍板边界与 `AC1–AC17`（一期 P0 退出门验收 `AC1–AC16`，P1 `AC17` 归 `O02`）**、**零修改冻结 `W/core/*` 6 个生产核心契约文件及既有 `db/migrations/0000..0005` / `W/migrations.sql`** 前提下，用类型边界、单一写入者与机械门禁权威收口全部 `Open Technical Issues`（`B07`、`B08`、`6+2 ADR` 与 `O04`）：① **双拓扑统一 Store Port**（自管内嵌预编译 `start-host.mjs` + 独立签名 JIT Node 24 + 内置 `node:sqlite` WAL + 共享 `contracts/` Schema 的本地轻量 `US-001`；外接外部 `US-001` + PG18），通过先将 `UnifiedWorkbench.tsx` 与 `./stories/Workflow` 解耦为可选 `storyOverlaySlot` 再由 Vite 直编，彻底消除 `next/*`/`@fixtures/*`/`CARGO_MANIFEST_DIR`/`tsx`；② **Tauri 原生 IPC `fetchImpl` + `tauri::ipc::Channel` 承载 REST/SSE** 实现主 WebView 真正 `0` 令牌/句柄，并同步封堵 `/api/plane1/[...path]` 与 `/api/plane1/batch-issues/[...path]` 两条零 Cookie 旁路；③ **单一写入者 `DecisionCommitOrchestrator`（含冻结 `W/core` 零修改双层错误映射桥）+ 外层 `DecisionVisibilityGuard` + 14 张 Strictly Additive 新表（四列 `wb30_operation_aliases` 与 `scopedOpId`）** 彻底闭合 `B07`/`B08`；④ **唯一 F05 主窗 CSP 差异 `frame-src opcorbit-card:`（`child-src 'none'` 零改）+ `opcorbit-card://<card-nonce>` + `sandbox="allow-scripts"` + `MessageChannel` 窄桥** 承载隔离微卡片；⑤ **Gate 0 → Gate 1（以 `origin/main@8faba325` + `wb30-be-c3@6919299e` 合入与 PG18 `0006` 基表纳入为准）→ Gate 2（M1–M4 零重叠单写车道）** 推进，安全收口 PR 设为不可回退前向基线，60s 回滚严格走特性/只读维护开关。

### 证据分级声明（实测 / 推断 / 未知）
- **实测（2026-12-31 18:10 CST 本地不可变 Git 对象、`shasum`、GitHub API 与 Orca CLI 核验）**：
  - 上游锁版 6/6 文件（含 `B12@e23fa446` `0 BLOCK`）与 R1 复审报告 `plan-review-r1.md@76acb11d` 全部逐字节核验吻合；
  - `origin/main` 已推进至 `8faba325de8f953b466430f9f4f63564d95174d7`（**PR `#18` 时钟确定性门禁已于 `17:18 CST` 合入**，真实命令为 `pnpm run check:engineering-os` 与 `pnpm run test:time-travel`）；PR `#19`（`chore/update-repo-refs-to-zanehu-ai`，仅改 13 个文档/测试路径引用 `+38/-38`）当前 `OPEN`；
  - CoS `Item 130 (OOH-WB1230-BE)` 已推进至 **`zanehu-ai/wb30-be-c3 @ 6919299e`**（47 路由、33 张追加 PG18 DDL、`wb30-state.json`、`enableWb30` 默认关、`0 P0 / 0 P1` 挂 `Needs you` 待 Zane 拍板分 4 PR 推入主干）；
  - `wb30-be-c3 @ 6919299e` 相对 `I0 @ 9736e2c`：`W/core/*` 中 **6 个生产核心契约文件 + `core.test.ts` 共 7/7 零漂移**，仅 `W/core/test-harness.ts` 变动 `+17/-1` 行；
  - 已在 `6919299e` / `8faba325` 逐行实证全部 5 处待收口痛点：① `UnifiedWorkbench.tsx:2,4560` 经 `./stories/Workflow` → `./StoryTools` 传递拉入 5 个 `next/link`/`next/navigation` 组件与 `@fixtures/*`（纯 `features/*/wb30/**` 零 `next/*`）；② `app/api/plane1/batch-issues/[...path]/route.plane1.ts:128` 存在第二条零 Cookie 自动注 `PLANE1_MIP_SESSION_TOKEN` 旁路；③ `R/server.ts@6919299e` 仍存在双写桥（`L4336,4375`）、`defaultActorId`（`L1430-1441`）、mobile 写（`L1087-1120,2255`）、`W/home/service.ts:639-670` 漏判 `revoked`、`R/host-app.tsx:592` `member` 掉旧壳；④ `8faba325:R/ip01-detach-session.ts:7` 已原生使用 Node 24 内置 `import { DatabaseSync } from 'node:sqlite'`；⑤ `8faba325:.github/workflows/ci.yml:58-60` 仅遍历 `db/migrations/*.sql`。
- **推断**：基于 Tauri 2 + WebKit CSP3 规范推演 `frame-src opcorbit-card:` 与 `child-src 'none'` 兼容、`tauri::ipc::Channel` 承载 SSE、`MessageChannel` 隔离与 `fsetxattr` 归属校验可行。
- **未知（严禁预设为已通过，归 `O04` 与实机外循环验收）**：① macOS 13–15 真机 WKWebView 是否因 `child-src 'none'` 误拦 `opcorbit-card:`，以及自定义协议 iframe 是否与主窗共享 WebContent 进程（需真机 `while(true){}` 红队实测）；② 固定证书重签后 macOS Keychain ACL 免弹窗矩阵及 Node 24 Sidecar 独立 JIT entitlement 重签启动实测；③ `Item 130` 最终合入 `origin/main` 的确切 commit SHA 及 PR `#19` 合入顺序。

---

## §1 精确仓基线、上游版本锁与 `Open Technical Issues` 处置

### 1.1 代码仓实时基线锚点（只读实证，行号统一锚定 `origin/main@8faba325` 与 `wb30-be-c3@6919299e`）

| 锚点 | 坐标 / Commit SHA | 实测状态与对本蓝图的约束 |
|---|---|---|
| **权威代码仓** | `zanehu-ai/opcorbit-harness`（`repo://zanehu-ai/opcorbit-harness`） | 旧路径 `repo://legacy-archived/opcorbit-harness` 已从磁盘删除；本地 `main` 尚停 `5b49ac6`，Gate 1 开工前须快进至最新 `origin/main` |
| **实时 `origin/main`** | `8faba325de8f953b466430f9f4f63564d95174d7` | **已合入 PR `#18`（时钟确定性门禁）**；`package.json` 真实脚本为 `pnpm run check:engineering-os` 与 `pnpm run test:time-travel`；Gate 1 中“等 PR `#18` 合入”已满足 |
| **在途开放 PR `#19`** | `chore/update-repo-refs-to-zanehu-ai`（`OPEN`） | 仅改 13 个文档/测试路径引用（`+38/-38`），不触碰业务协议，Gate 1 核验合入顺序防文本冲突 |
| **上游参考锚点** | `M(旧) = 7f64e7d1` · `I0 = 9736e2c7` · `IA = 5c39e8ff` · `IB(merge) = 0a4bbbe5` | Product `v1.3` 与 B10/B11/B12 的历史静态锚点 |
| **实时 `wb30-be` 候选** | **`zanehu-ai/wb30-be-c3 @ 6919299e`**（Item 130 `Needs you` 待推 `PR1a/1b/2/3`） | 47 路由（A1–A4 + B1–B4）、33 张追加 PG18 DDL、`wb30-state.json`、`enableWb30` 默认关、与 `apps/desktop/**` 改动交集为 `0`；`W/core/*` 中 **6 生产核心文件 + `core.test.ts` 共 7/7 零漂移**，仅 `W/core/test-harness.ts` 增 `+17/-1` 行（待 §6.1 T1 确认重锁 8/8） |
| **既有数据库迁移与 CI** | `db/migrations/0000_f0_init.sql` .. `0005_ip01_recovery_and_draft_work.sql`；`W/migrations.sql`（33 表）；`.github/workflows/ci.yml:58-60` 仅扫 `db/migrations/*.sql` | **0000..0005 与 `W/migrations.sql` 零修改**；Gate 1/M2-0 由 Role `I` 先将 33 张基表纳入 `db/migrations/0006_wb30_base.sql`（若 `Item 130` 尚未推入 `db/migrations/`），本蓝图 14 张新增表紧随其后落 `db/migrations/0007_desktop_hardening.sql`（Strictly Additive DDL） |

### 1.2 上游产品版本锁清单（实测 SHA-256 全部吻合）

| 产物 | 完整路径 | 实测 SHA-256（`sha8`） | 效力定位 |
|---|---|---|---|
| **锁版 `Intent + Spec v1.3`** | `external-lock://product/opcorbit-mac-v0.1/intent-and-spec-v1.3.md` | `8cc979861df06c7e90663e88609cf29281faff6253d1e5de4fb0623af4e91321`（`8cc97986`） | 产品意图、9 条已拍板边界与业务级 `G→R→AC` 锁版真源（Q2 硬止损封版，禁开 `v1.4`） |
| **高保真交互原型 `v0.9`** | `external-lock://product/opcorbit-mac-v0.1/opcorbit-mac-hifi-v0.9.html` | `6981dd67f01fac6502819ef7c3771e3c193a07450b5701f91a096124347d2914`（`6981dd67`） | 视觉布局与交互示意真源（B9–B12 连续 17/17 静态通过；不作后端/运行验收证据） |
| **Stage A 基线审计** | `external-lock://product/opcorbit-mac-v0.1/repo-baseline-audit.md` | `ae5f6d6a32badce2ca71661a56c16d2677cbc9fa6700b74a377de3185c774edb`（`ae5f6d6a`） | 历史仓内基线实证（行号偏差已在 `v1.3` 与本蓝图校正） |
| **Codex 异构终审 `B10`** | `external-lock://product/opcorbit-mac-v0.1/codex-blind-review-v1.1.md` | `ead9bf07fa01688658881b597d66307d3ccd7b288db01fd411d52cafe77e0620`（`ead9bf07`） | 异构 `gpt-6.3-astra ultra` 独立盲审（12/14 已闭，仅余 `B07/B08`） |
| **Gemini 隔离复审 `B11`** | `external-lock://product/opcorbit-mac-v0.1/gemini-isolated-review-v1.2.md` | `c9256b806c58a188527b60397705409d1d944a50923a240917056e2be302cb11`（`c9256b80`） | 同家族隔离复审（定位 `B07/B08` 最后 5 处微距缺口） |
| **终检参考 `B12`** | `external-lock://product/opcorbit-mac-v0.1/gemini-isolated-review-v1.3.md` | `e23fa4465c3400f1a4475696ba8975d8a089d70c759f11f579cca479bb63ef7c`（`e23fa446`） | 同家族隔离复审终检报告（`0 BLOCK / 4 OPEN`，核验 `B07/B08` 闭合；仅作只读参考） |
| **本蓝图 R1 复审报告** | `external-lock://architect/opcorbit-mac-v0.1/plan-review-r1.md` | `76acb11da2b0ed77493e1e355d6d5887031f31db999d576fa7c79dfa33dbedbc`（`76acb11d`） | 同家族隔离外循环 R1（`5 P0 + 6 P1 + 5 P2`，本 `v1.1` 全部逐项闭合） |

- **Zane 锁版与 9 条不可更改产品边界**：严格承接 Zane `e3341`、`e3361`、`e3385`、`17:26 CST`（Codex 紧张期统一用 Gemini 额度并声明同源）及 `Item 136 Q2`（17:50 CST 硬止损封版移交 Architect）；**本蓝图对 9 条产品边界与全部业务 AC 零缩水、零擅改**。

### 1.3 `Open Technical Issues` 处置总账（100% 映射收口，含 R1 5 P0 闭环锚点）

| 移交问题域 | 核心技术缺口 | 本蓝图权威收口落点 | 倒金字塔执行层 |
|---|---|---|---|
| **`B07` 单项撤权、IB 6 态迁移与三端投影** | `W/home/types.ts:82-98` 5 态 `serverState` 与 6 态 `executionPermission`（`'hidden'`）；`W/home/service.ts:639-670` `GET /source` 漏判 `revoked`；`GET /home` 漏 `{resolved\|verifying, revoked}`；单主体 vs 决定级撤权模型；⑤→⑥ 同主体并发暂缓竞态 | §3.2（穷尽 `migrateIbDecisionAuth` + `wb30_decision_actor_permissions` + 外层 `DecisionVisibilityGuard` 全 6 类路由表 + 全 `5×2` 投影 + 第 ⑥ 步重验） | Layer 1（穷尽类型与单主体表）+ Layer 3（外层守卫 & 事务重验） |
| **`B08` 冻结 `wb30_outbox` 防撞、旧号 `X`、`412` 桥接与双账分立** | `W/core/schema.sql:91` 缺 `tenant_id/actor_id`；冻结 `W/core/contracts.ts:77-108` 无 `412` 与细分领域错误码；迁移前旧无别名 `IB` 行缺信封；`review_report` 载荷剔除时变 `costPolicyVersion`；`R/server.ts@6919299e` 双写桥（`L4336,4375`）与 `defaultActorId`/`mobile` 旁路 | §3.3（51 字符 `scopedOpId` + 14 张 Additive 新表 + **冻结 `W/core` 双层错误映射桥** + 旧无别名行 `409 LEGACY_OPERATION_PAYLOAD_UNVERIFIABLE` + 7 步 `DecisionCommitOrchestrator` + `wb30_outbox`/`wb30_external_effects` 物理分表） | Layer 1（复合主键 & 桥接类型）+ Layer 3（单事务 & 幂等管道） |
| **ADR-1（+ §7.2 问 1）** | `UnifiedWorkbench.tsx` 传递导入 `next/*` 与 `@fixtures/*`；脱仓打包与 Node 24 V8 JIT entitlements；SQLite 驱动与 33+14 表方言镜像；PG18 `0006` 基表衔接；写前 `T1→startRun→T2`；二期执行器单写口 | §2.2 ADR-1 & §3.4（`storyOverlaySlot` 解耦 + Vite alias + Node 24 `node:sqlite` + `sqlite-schema.sql` + `0006_wb30_base.sql` + `wb30_run_reconcile_state` 独立表 + `W/execution/LiveExecutorPort`） | Layer 1（Store Port & 运行模式互斥）+ Layer 2（Vite/打包/双库一致单测） |
| **ADR-2** | 封堵 `/api/plane1/[...path]` 与 `/api/plane1/batch-issues/[...path]` 双零 Cookie 旁路；C3 真正零凭据传输；`/control/v1/epoch-check` 与本地轻量 `US-001` 复用且守 `R4-01`；6 断点+哨兵跨部署补撤 | §2.2 ADR-2 & §3.4（`proxy.ts` 覆盖全路由 + **Tauri IPC `fetchImpl` & `tauri::ipc::Channel` SSE** + `contracts/control-plane-epoch-check.ts` 共享契约 + `issuerFingerprint` 分区 + `clean_exit_marker`） | Layer 1（IPC 零凭据域 & 共享契约）+ Layer 3（6 断点原子落锁） |
| **ADR-3（+ §7.2 问 2）** | 双轨离线插件、Seatbelt + `egress-proxy`、持久四元组 `wb30_free_target_allowlist`、4 阶段单事务 `p1tkt.v2` 与隔离写者归属 | §2.2 ADR-3 & §3.4（`packages/plane1-plugin-broker`、`ActionExecutionGate`、`p1tkt.v2`、隔离写者租约 + `fsetxattr`） | Layer 1（18 字段摘要 & 持久白名单表）+ Layer 3（单事务 & OS 沙盒） |
| **ADR-4** | 唯一 F05 主窗 CSP 差异、`opcorbit-card://` 协议、8 禁令、完整 `CARD_SANDBOX_CSP`、`portBinding` 与 WKWebView 红队 | §2.2 ADR-4 & §3.4（三处 CSP 逐字节单测 + Rust URI Scheme Handler + `MessageChannel` 窄桥 + `2000ms` 看门狗） | Layer 2（CSP 机械断言）+ Layer 3（WKWebView 红队 E2E） |
| **ADR-5** | 原生四件套最小能力隔离、Rust 二维窗口-命令鉴权矩阵、`wb30_notification_dedupe` 持久表、6 生命周期与睡眠唤醒重验 | §2.2 ADR-5 & §3.4（分离 `default.json` / `quick-capture.json` + **`verify_caller_context_for_command`** + `wb30_personal_inbox_drafts` + 3 类互斥双重鉴权通知） | Layer 2（Capability & 矩阵单测）+ Layer 3（生命周期状态机） |
| **ADR-6** | `wb30-be-c3` 合流门禁、补齐全部必改路径的 6 模块单写、`R4-01` 三方向 CI、无安全回退倒退的 60s 开关回滚 | §5 & §6（Gate 0–2 含 `M1-Prep-Front`、完整 6 模块写路径表、三方向 CI 夹具、前向安全基线 + 60s 开关回滚） | Layer 2（三方向 CI + 冻结校验）+ Layer 4（Role `I` 串行队列） |

---

## §2 系统架构、聚焦 `Before → After` 架构图与 6+2 ADR 裁决

### 2.1 聚焦改动面的 `Before → After` 架构对比（仅呈现本次决策核心节点）

```mermaid
flowchart LR
  subgraph BEFORE["Before（现状：origin/main@8faba325 + wb30-be-c3@6919299e）"]
    direction TB
    B_UI["Desktop WebView (App.tsx)<br/>挂旧 Plane1CockpitShell<br/>持有明文 session_token<br/>默认连 127.0.0.1:3000"]
    B_RUST["Tauri Rust 宿主<br/>硬编码 CARGO_MANIFEST_DIR + tsx<br/>0 原生插件 / frame-src none<br/>verify_caller_context 仅核顶窗 URL"]
    B_WEB["Next.js Web<br/>无全局门禁 / 裸 SSR 合成首页<br/>/api/plane1/* 与 batch-issues 双旁路自动注 token"]
    B_SRV["Plane1RuntimeServer<br/>先写 FileBackedDecisionStore<br/>再 try/catch 同步 HOME (L4336/4375)<br/>UnifiedWorkbench 经 stories 拉入 next/*<br/>GET /source 漏撤权 / member 掉旧壳"]
    B_UI -->|"明文 token + 直连"| B_SRV
    B_RUST -->|"get_plane1_bootstrap 泄 token"| B_UI
    B_WEB -->|"双零 Cookie 旁路"| B_SRV
  end

  subgraph AFTER["After（目标：一期离线体验预览 + 统一架构硬化）"]
    direction TB
    A_UI["Desktop WebView (tauri://localhost)<br/>Vite 直编 UnifiedWorkbench(无 stories) + features/*/wb30<br/>0 明文凭据 / 0 句柄 / 8 分支穷尽角色路由<br/>唯一 CSP 改 frame-src opcorbit-card:"]
    A_CARD["隔离脚本微卡片 iframe<br/>opcorbit-card://<card-nonce><br/>sandbox=allow-scripts / connect-src none<br/>MessageChannel 逐字段白名单窄桥"]
    A_RUST["Rust 可信宿主 (Tauri 2 · 零 JIT Hardened Runtime)<br/>1. 原生登录/Keychain + IPC fetchImpl & Channel SSE<br/>2. 独立 JIT 签名 Node24 Sidecar + start-host.mjs<br/>3. opcorbit-card:// + p1tkt.v2 + 窗口-命令二维校验<br/>4. 分离 quick-capture 能力 + 通知/哨兵/6断点锁"]
    A_WEB["Next.js 统一认证门禁<br/>proxy.ts + Server Layout 守全路由<br/>双封 /api/plane1/* 与 batch-issues 自动注 token"]
    A_CORE["Plane1RuntimeServer (唯一状态边界)<br/>• DecisionVisibilityGuard (全6类撤权守卫)<br/>• DecisionCommitOrchestrator (唯一写入者+W/core桥)<br/>• 写前出队 T1→startRun→T2<br/>• packages/plane1-plugin-broker (Seatbelt+egress)<br/>• W/core 6 生产核心文件零修改"]
    A_DB["统一 Store Port (按 issuerFingerprint 分区)<br/>自管: 内置 node:sqlite WAL (33+14 表镜像)<br/>外接: PostgreSQL 18 (0006 基表 + 0007 14新表)<br/>(二期预留 W/execution/LiveExecutorPort)"]

    A_UI <-->|"零凭据 Tauri IPC (desktop_api_fetch / Channel SSE)"| A_RUST
    A_UI <-->|"MessagePort(受限白名单)"| A_CARD
    A_RUST -->|"opcorbit-card:// 只读静态资产"| A_CARD
    A_RUST -->|"Rust 内存注入 US-001 断言 + p1tkt.v2"| A_CORE
    A_WEB -->|"验 opcorbit_session 后签发短期断言"| A_CORE
    A_CORE -->|"单事务(node:sqlite / PG18)"| A_DB
  end

  BEFORE -. "Gate 1 + M1→M4 前向增量硬化（零破 W/core）" .-> AFTER
```

### 2.2 6+2 项 ADR 架构选型裁决（Three Elemental Skills：Design Principles × Project Goals × Empirical Research）

| ADR | 裁决方案（含备选与被拒原因） | Design Principles（不变量与门禁层） | Project Goals（用户完成步与阈值） | Empirical Research（基线、对照与证据/未知） |
|---|---|---|---|---|
| **ADR-1**<br>双拓扑宿主、双库持久化 + **§7.2 问 1 端口图** | **采纳**：① **解耦 `UnifiedWorkbench.tsx` 对 `./stories/Workflow` 的静态依赖**（抽为可选 prop `storyOverlaySlot?: ReactNode`，Web `/cockpit` 传入、Desktop 组合根零导入 `./stories/*`，彻底切断 `next/link`、`next/navigation` 与 `@fixtures/*`；并将 `UnifiedWorkbench.tsx:139-140` 改走 `@opcorbit/plane1-cockpit-ui` 导出，`apps/desktop/vite.config.ts` 配 `@features/*` alias），再 **Vite 直编**至 `apps/desktop/dist`（拒选「加载本地 Next.js `/cockpit`」，保 `tauri://localhost` 边界）；② **自管内嵌预编译 `start-host.mjs`（esbuild 打包，零 `tsx`）+ 独立签署最小 V8 JIT entitlement 的 Node 24 Sidecar（主 Tauri 二进制保持零 JIT Hardened Runtime）+ Node 24 内置 `node:sqlite` WAL（零第三方 `.node` 扩展）+ 本地轻量 `US-001`**；**外接连外部 `US-001` + PG18（`0006_wb30_base.sql` + `0007_desktop_hardening.sql`）**，两者共享 `Wb30PersistenceAdapter` 与双库一致性单测（`sqlite-schema.sql` 镜像全部 33+14 表）；③ **写前出队建档 `T1 → startRun → T2`**；④ `W/core/` 外预留独立 `W/execution/LiveExecutorPort`。 | `runtimeMode: 'offline_experience_preview' \| 'live'` 互斥类型（Layer 1）；`live` 未注真执行器启动即 `fail-closed`；`T1` 事务先落 `wb30_runs(queued)` 再调 `startRun` 保证任何可恢复 `A1` `executorAcceptedCount === 0`（Layer 3）；`R4-01` 三方向 CI + Vite 零 `next/*` 构建检验（Layer 2）。 | 脱仓冷开双拓扑走通登录→项目提交→重启读回，冷启 `3×10` 最近秩 `p95 ≤ 1500ms`（G1/G5，AC1/AC2/AC11/AC12）。 | 实证：`6919299e:UnifiedWorkbench.tsx:2` 经 `Workflow→StoryTools` 拉入 5 个 `next/*` 与 `@fixtures/*`，而纯 `features/*/wb30/**` 零 `next/*`；`8faba325:R/ip01-detach-session.ts:7` 已用 `node:sqlite`；`ci.yml:58-60` 仅扫 `db/migrations/*.sql`；未知：真机冷启与 Node 24 独立 JIT 签名重签待实测（O04）。 |
| **ADR-2**<br>双认证域收口、C3 IPC 零凭据与跨部署撤权 | **采纳**：① `US-001` 唯一身份签发，**同步关闭 `/api/plane1/[...path]/route.plane1.ts:276` 与 `/api/plane1/batch-issues/[...path]/route.plane1.ts:128` 两条零 Cookie 自动注 Token 旁路**（静态 token 降格为服务间内部密钥）；② Web 新建 `proxy.ts` + 服务端布局守卫覆盖 `/`、`/today`、`/cockpit`、`/cockpit/batch-issues`、`/cockpit/proto-ai-os`、`app/(workspace)/**`，`login/page.tsx:55` 升级安全相对 `?next=`；③ **Desktop 端彻底废弃前端持有任何 token 或 loopback 代理句柄**：经 `R/http-cockpit-adapter.ts:136` 已预留 `fetchImpl` 注入 **Tauri 原生 IPC（`desktop_api_fetch` + `tauri::ipc::Channel` 承载 SSE）**，登录输入与凭据注入全在 Rust 内完成（拒选「JS 持句柄连 `127.0.0.1:0`」，因其对多请求自相矛盾且复用即成等价 Bearer 破 C3）；④ `/control/v1/epoch-check` 与小写分区 Schema 下沉 **`contracts/control-plane-epoch-check.ts`**（Role `I` 维护），供自管轻量 `US-001` 与外接 `src/control-plane/control-worker.ts` 同源共用且严守 `R4-01`；⑤ 按 `issuerFingerprint` 物理分区 + `clean_exit_marker` 哨兵 + 6 断点先落锁后清屏销毁凭据 + 零残留旧 Bearer 重连原生再认证补推 `/control/v1/revoke`。 | 主 WebView 仅收脱敏 `SanitizedSessionView`，JS 内存与 HTTP 层明文凭据/句柄 `= 0`（Layer 1）；`clean_exit_marker = dirty` 先于免重输激活落盘（Layer 3）；共享 `contracts/` Schema 保证自管/外接对小写 `tenanta:*` 与两类 `400` 行为 100% 一致（Layer 1/2）。 | 空 Keychain 与异常重启业务 DOM/请求 `= 0`；正常撤权清屏 `max ≤ 1000ms`；双旁路直调返 `401`；跨部署与 6 断点不丢锁不串锁（G2，AC3/AC4）。 | 实证：`8faba325:batch-issues/route.plane1.ts:128` 零 Cookie 注 `PLANE1_MIP_SESSION_TOKEN`；`6919299e:R/http-cockpit-adapter.ts:136` 已预留 `fetchImpl`；`control-worker.ts:494-552` 尚无 `/epoch-check`；未知：固定证书重签 Keychain ACL 对照待真机实测（O04）。 |
| **ADR-3**<br>双轨插件、单事务 `p1tkt.v2` + **§7.2 问 2 全链路** | **采纳**：① 新建隔离包 `packages/plane1-plugin-broker` 统一承载 `.mcpb`（MCP `2025-03-26` + Node 24 + 动态 Seatbelt + `egress-proxy`）与本地 `SKILL.md` 目录（零子进程 + `dirSha256`）双轨审核安装；② 持久化四元组表 `wb30_free_target_allowlist` 执行一期全出口零付费前置硬拦；③ 扩展 `p1tkt.v2`（18 字段 `bindingDigest` + `plugin_install/upgrade/write_or_egress`），**当前部署单库单事务 `ActionExecutionGate`**（阶段 A 原子消费两凭证且禁写外部目标 + 阶段 B 全三层实时重鉴权 + 阶段 C 隔离写者租约/OS 终止硬证+临时件封存+`fsetxattr` 原子归属）；④ **`DecisionCommitOrchestrator` 唯一决定写入者（含冻结 `W/core` 双层错误映射桥）+ `DecisionVisibilityGuard` + `wb30_decision_actor_permissions` + 四列 `wb30_operation_aliases` + `wb30_outbox`/`wb30_external_effects` 双账分表**。 | `W/access` 仅做只读策略评估，禁提前独立消费；单事务锁死两凭证；7 步唯一管道 + 双层错误映射桥保证零修改 `W/core/*` 且精确输出 `412`/细分错误码（Layer 1/3）；外接缺原生确认 `403` `fail-closed`。 | 双轨装/停/更与 4 条联单 19/19 可联查；B07/B08 全 7 组（15 组载荷摘要）双库原始入口零歧义；故障窗主窗交互 `p95 ≤ 100ms`（G3/G5，AC5–8, AC13–14）。 | 实证：`W/core/contracts.ts:77-108` 无 `412` 且仅 12 枚举；`6919299e:R/server.ts:4336,4375` 仍双写、`W/home/service.ts:639-670` 仍漏 `revoked`；19/19 联单与 15/15 载荷摘要已独立 Python 全长复算通过。 |
| **ADR-4**<br>唯一 F05 差异与隔离任意脚本微卡片 | **采纳**：① 主窗 CSP **唯一允许变更仅 `frame-src 'none'` → `frame-src opcorbit-card:`**，`child-src 'none'` 零改（三处真源逐字节单测；若真机 WebKit 误拦则 `fail-closed` 停卡保对话并退回重审）；② Rust 注册独立 `opcorbit-card://<card-nonce>` 协议，按次挂载签发 CSPRNG nonce，返回逐字节 `CARD_SANDBOX_CSP`（`connect-src 'none'`）并强制 `sandbox="allow-scripts"`（禁 8 标志、禁 `srcdoc`）；③ 宿主维护 `portBinding` + 逐字段白名单序列化器 + `MessageChannel` 窄桥 + `2000ms` 死循环看门狗强拆。 | 三源 CSP 机械单测 + `T/security.rs` 4 条新断言（Layer 2）；`portBinding` 补齐 `T/lib.rs:34-41` 顶窗校验局限（Layer 1/3）；撤权/切项/升版/停插件立即吊销 nonce（续取 `403`）。 | 合法脚本卡片交互排序并联动同对象抽屉，红队逃逸（外联/读宿主/`webkit.messageHandlers.ipc`）`= 0`，转交预览零投递（G4，AC9/AC10）。 | 实证：三处基线 CSP 逐字节一致（`0806a4d9...`），唯一差异后为 `450833e9...`，`CARD_SANDBOX_CSP` 为 `a2f011a0...`；未知：macOS 13–15 WKWebView `child-src 'none'` 与进程共享实况待红队实测（O04）。 |
| **ADR-5**<br>macOS 原生四件套、二维窗口校验与 6 生命周期 | **采纳**：① 独立能力文件 `capabilities/default.json`（仅 `main`）vs `capabilities/quick-capture.json`（仅 `quick-capture`，限 `submit_quick_draft` + `hide_quick_capture`）；② **同步升级 Rust `verify_caller_context` 为窗口-命令二维矩阵 `verify_caller_context_for_command(&window, cmd)`**（杜绝 `quick-capture` 越权调 `main` 命令或被旧单窗白名单误拒）；③ 独立四列主键表 `wb30_personal_inbox_drafts` + 跨重启通知去重表 `wb30_notification_dedupe`；④ `⌘W` 拦截 `CloseRequested` 隐藏保活、`Quit` 仅停自管进程；⑤ `NSWorkspaceDidWakeNotification` 睡眠唤醒先冻结再重验；⑥ 3 类互斥白名单通知双重鉴权与撤权清通知中心。 | 独立 capability JSON + Rust 二维窗口-命令矩阵单测（Layer 2）；草稿/去重表按 `issuerFingerprint` 分区且与任务表物理分离（Layer 1）；6 生命周期状态机硬隔离未核验态（Layer 3）。 | 快记原样跨重启读回、热键冲突降级托盘、3 类通知精准不重发且零心跳噪音、睡眠/退出不丢活不误杀外接服务（G6，AC15/AC16）。 | 实证：`8faba325:T/security.rs:15-21,293-305` 与 `T/lib.rs:34-41` 硬编码单窗 `main` + 扁平命令表；`Cargo.toml` 现为 0 原生插件；`R/http-cockpit-adapter.ts@6919299e:2138` 旧草稿绑定 `botId`。 |
| **ADR-6**<br>单写治理、合流门、`R4-01` 三方向 CI 与无倒退 60s 回滚 | **采纳**：① 保持 `Gate 0 → Gate 1 → Gate 2 (M1-Prep-Front + M1→M4)` 串行退出门，6 模块补齐全部必改路径与 `AGENTS.md` 角色委托；② 保留 `verify-commercial-isolation.mjs` 原双 profile 规则并补齐方向 2（`packages/plane1-* ↛ app/features/apps`）与方向 3（非 `apps/desktop ↛ @tauri-apps/*, apps/desktop/**`）机械 CI；③ 全部新表仅 Strictly Additive DDL；④ **将 `M1-Auth` 与 `M2-SingleWriter/Guard` 定为不可 revert 前向安全基线 PR**，60s 回滚严格走运行时特性/只读维护开关。 | 三方向 CI 违规 `exit 1`（Layer 2）；`W/core` 生产 6 文件 + `core.test.ts` 7/7 冻结守卫（Layer 2）；Role `I` 独占根配置、迁移、`contracts/` 与 `R4-01` 规则（Layer 4）。 | 零双写冲突合入 `wb30-be-c3`，每阶段独立可验且 60s 回退绝不恢复旧旁路或双写桥（B11，全阶段退出门）。 | 实证：`rules.ts:19-87` 与 `verify-commercial-isolation.mjs:56-108` 漏扫方向 2/3；`6919299e` 仍含双写桥与 5 项安全缺陷故禁 `git revert M2`；PR `#18` 已合 `8faba325`。 |

---

## §3 模块边界、接口/状态契约与倒金字塔门禁落点

### 3.1 倒金字塔（Poteto Pyramid）四层门禁分布

| 倒金字塔层级 | 强制落点（机械阻断，零文档代修复） | 对应约束 |
|---|---|---|
| **Layer 1 · 数据结构、状态归属与类型边界** | ① 互斥 `runtimeMode`；② 穷尽 5 态 `CanonicalDecisionServerState` + 2 态 `CanonicalExecutionPermission` + `migrateIbDecisionAuth` + 独立表 `wb30_decision_actor_permissions`；③ 完整 8 分支 `Plane1HostAccess` 穷尽分发消除 `member` 掉旧壳；④ 14 张 Strictly Additive 新表（含四列 `wb30_operation_aliases`、`wb30_run_reconcile_state`、`wb30_free_target_allowlist`、`wb30_notification_dedupe`、`wb30_personal_inbox_drafts` 及 `wb30_outbox`/`wb30_external_effects`/`wb30_plugin_executions` 物理分表）；⑤ Tauri IPC `fetchImpl` + `SanitizedSessionView` 使主 WebView 零凭据/零句柄；⑥ 冻结 `W/core` 双层错误映射类型桥 + `contracts/control-plane-epoch-check.ts` 共享契约；⑦ `T1` 写前建档分离 `A1`（无 `runId`）与 `A2`（有 `runId`） | B01/B02/B04/B06/B07/B08/B09/B10/N01/N02 |
| **Layer 2 · 编译、静态检查与自定义 Lint/CI** | ① `verify:commercial-isolation` 升级三方向机械 CI（3 负例 + 1 正例夹具）；② Desktop Vite 生产构建零 `next/*` / `@fixtures/*` 打包校验；③ 3 处主窗 CSP 逐字节相等断言 + `T/security.rs` 4 条新断言；④ `capabilities/{default,quick-capture}.json` + Rust 二维 `verify_caller_context_for_command` 单测；⑤ `W/core` 冻结 SHA-256 守卫 + `pnpm run check:engineering-os` + `pnpm run test:time-travel` + `gitleaks`（0 leaks）；⑥ `node:sqlite` 与 PG18 双库契约一致性套件 | B05/B11/C2/C3/C4 |
| **Layer 3 · 运行时单事务校验、OS 沙盒与 Evals** | ① `DecisionVisibilityGuard` 外层全 6 类路由守卫；② `DecisionCommitOrchestrator` 7 步管道 + 10 元组盲审 + 第 ⑥ 步并发重验；③ `ActionExecutionGate` 4 阶段单事务 + `p1tkt.v2` 18 字段 `bindingDigest` + 阶段 B 全三层实时重鉴权 + 阶段 C 隔离写者租约/OS 终止硬证+`fsetxattr`；④ `wb30_free_target_allowlist` 四元组前置拦截；⑤ `clean_exit_marker` + 6 断点原子落锁；⑥ Seatbelt + `egress-proxy` + `opcorbit-card://` + `2000ms` 看门狗 + 真机 WKWebView 红队 | B02/B03/B04/B05/B06/B07/B08/B09/B10/N01–N03 |
| **Layer 4 · 最小文档与人工高危复核** | 仅留本 `plan.md`、仓内 `work/opcorbit-mac-v0.1/` 索引与交付回执；高危 F05 变更、架构取舍 `T1–T3` 与 Gate 1 合入由 Zane + Role `I` 签核，外循环只读复审硬上限 2 轮 | Engineering OS 通道 2 |

### 3.2 `B07` 权威契约：IB 6 态保守迁移、单主体撤权表、全 6 类守卫与全 `5×2` 投影

> 全部位于 `W/core/*` 外侧（`packages/plane1-cockpit-runtime/src/wb30/home/` 与 `packages/plane1-cockpit-runtime/src/decision-orchestrator/`），**零修改冻结 `W/core/*`**。

```ts
// 1. 精确对齐 IB/C3 W/home/types.ts:82-98 的 5 态底层存储与 2 态规范写权
export type CanonicalDecisionServerState =
  | 'pending'
  | 'needs_evidence'
  | 'verifying'
  | 'resolved'
  | 'revoked';

export type CanonicalExecutionPermission = 'allowed' | 'revoked';

export type IbRawExecutionPermission =
  | 'hidden'
  | 'none'
  | 'pending'
  | 'granted'
  | 'revoked'
  | undefined;

/**
 * 穷尽保守迁移函数（Fail-Closed，决定级覆盖该决定下全部主体）：
 * - IB 'hidden' 唯一确定性提升为 { serverState: 'revoked', executionPermission: 'revoked' }
 * - IB 'granted' 仅当 serverState !== 'revoked' 时映为 'allowed'
 * - 其余非 'granted'（'revoked'|'none'|'pending'|undefined）保留 serverState 原值并映为 'revoked'
 */
export function migrateIbDecisionAuth(input: {
  readonly serverState: CanonicalDecisionServerState;
  readonly executionPermission: IbRawExecutionPermission;
}): Readonly<{
  serverState: CanonicalDecisionServerState;
  executionPermission: CanonicalExecutionPermission;
}> {
  if (input.serverState === 'revoked' || input.executionPermission === 'hidden') {
    return { serverState: 'revoked', executionPermission: 'revoked' };
  }
  switch (input.executionPermission) {
    case 'granted':
      return { serverState: input.serverState, executionPermission: 'allowed' };
    case 'revoked':
    case 'none':
    case 'pending':
    case undefined:
      return { serverState: input.serverState, executionPermission: 'revoked' };
    default: {
      const _exhaustive: never = input.executionPermission;
      throw new Error(`Unexpected IB executionPermission: ${String(_exhaustive)}`);
    }
  }
}

/** 有效单项决定写权 = 决定级 execution_permission ∩ 单主体表 wb30_decision_actor_permissions（deny/revoked 绝对优先） */
export function resolveEffectiveDecisionPermission(
  decisionLevel: CanonicalExecutionPermission,
  actorLevel: CanonicalExecutionPermission | null,
): CanonicalExecutionPermission {
  if (decisionLevel === 'revoked' || actorLevel === 'revoked') {
    return 'revoked';
  }
  return 'allowed';
}
```

- **外层 `DecisionVisibilityGuard`（全 6 类读/写入口统一前置守卫，先于 `W/home/service.ts:639-670,1182-1353`、`W/core/idempotency.ts:736-785` 与 `R/server.ts@6919299e:1468-1487` 执行）**：
  1. 项目/空间无当前读权 → **6 类入口一律 `404 Not Found`**（读/外层拒审 `+1`，零泄露）；
  2. `serverState === 'revoked'`（含 IB `'hidden'` 提升项）→ **6 类入口（含 `GET /decisions/:id/source` 与 `side_chat`）一律 `403 ACTOR_REVOKED`**（零 `message_text`/答案/`receipt` 回显，拒审 `+1`）；
  3. `serverState !== 'revoked'` 且有效 `executionPermission === 'revoked'`（命中决定级或 `wb30_decision_actor_permissions` 单主体撤权）→ 写重试 POST、HOME 回查 GET、关联该决定的操作回执 GET、旧兼容读（含 `R/server.ts@6919299e:1468-1487` 单条与列表脱敏）**4 类一律 `403 ACTOR_REVOKED`**（禁回显答案/`receipt`/旧结果，拒审 `+1`）；**仅 `GET /decisions/:id/source` 与 `side_chat` 返回 `200`**（仅原提案文本，零写回执、零已交答案、审计 `0`）；
  4. `serverState !== 'revoked'` 且有效 `executionPermission === 'allowed'` → 放行。
- **三端同 `asOf` 投影契约 `projectDecisionSurfaceSummary`（穷尽全 `5×2 = 10` 组状态）**：首页、项目顶栏、托盘红点统一消费同一只读快照（禁止混拼 `localStorage` 本地待办）：`serverState==='revoked'` 剔除；`(pending|needs_evidence, revoked)` 单列 `revokedWriteCount`（不入 `pendingTotal`/`actionable`）；`(resolved|verifying, revoked)` 保留不可变状态元数据归入 `resolvedCount`/`verifyingCount`（零回显答案与 `receipt`）；其余可写项先应用外部效果待核覆写 `verifying`，再对 `pending` 应用本人未过期 `deferred`，计 `pendingTotal = actionableCount + needsEvidenceCount` 并正交单列 `verifyingCount`/`deferredCount`/`resolvedCount`。
- **`resume_deferred` 严格 5 步优先级 & 事务第 ⑥ 步并发重验**：过 ③ 后在同快照依序判 `① serverState∈{'resolved','verifying'} → 200 只读终态（verifying 优先于 resolved，全 0）` → `② expectedDecisionVersion 不符 → 412 DECISION_VERSION_MISMATCH` → `③ needs_evidence → 412 UNDERLYING_NEEDS_EVIDENCE` → `④ 本人无有效暂缓 → 412 NOT_DEFERRED_BY_ACTOR` → `⑤ 核 expectedPersonalRevision（不符 412 PERSONAL_REVISION_MISMATCH，匹配清除本人暂缓递增个人行版）`。第 ⑥ 步单事务内原子重验 `owner`、项目读权、决定级+单主体级撤权、策略/控制代次、`decisionVersion`、**提交主体本人 `effectiveState(actorId)`**（拦截同主体另一端并发 `defer` → `412 ACTOR_EFFECTIVE_STATE_CHANGED` 行 `5b` `0/0·+1·+1/0/0/0·0`）与 `adopt_report` 源绑定。

### 3.3 `B08` 权威契约：51 字符 `scopedOpId`、冻结 `W/core` 双层错误映射桥与 14 张 Strictly Additive 新表

1. **命名空间编码根治冻结 `wb30_outbox` 冲突（零改 `W/core/*`）**：
   - `scopedOpId = "op_" + sha256Hex([deploymentId, tenantId, actorId, clientOperationId].join("\0")).slice(0, 48)`（固定 51 字符，严格匹配 `W/core/schema.ts:27` `SAFE_IDENTIFIER_RE`）；跨部署、跨租户、跨主体同 `clientOperationId` 在 `wb30_operations`、`wb30_outbox(operation_id, seq)`、`eventId`、`dedupeKey` 与 `listByOperation` 上 **100% 零碰撞**。
2. **冻结 `W/core` 零修改双层错误映射桥（闭合 `P0-3`：零改 `W/core/contracts.ts:77-108`、`ports.ts:190-250`、`idempotency.ts:551-652`）**：
   - `DecisionCommitOrchestrator` **不调用冻结 `executeIdempotentCommand`**，直接经 `Wb30PersistenceAdapter.runInTransaction` 在当前部署唯一库（`node:sqlite` 或 PG18）单事务内原子操作全部相关表；
   - 写入 `wb30_operations`（行 `5b` `persistRejection=true`）与 `wb30_audit` 时执行确定性**双层映射**（使冻结 `W/core` TS 类型、`tsc --noEmit` 与既有 `core.test.ts` 100% 绿灯，同时对外 HTTP 路由与 `GET /operations/:id` 外层包装返回精确 `412` 与细分领域码）：

| 权威外层领域 HTTP 状态与错误码（`DecisionCommitOrchestrator` & 外层 `GET /operations/:id` 返回） | 写入冻结兼容列 `wb30_operations.(error_code, http_status)` / `wb30_audit.error_code` | 写入 `wb30_operations.response_json` & `wb30_audit.metadata_json` 权威载荷 |
|---|---|---|
| `412`（`ACTOR_EFFECTIVE_STATE_CHANGED` / `DECISION_VERSION_MISMATCH` / `PERSONAL_REVISION_MISMATCH` / `UNDERLYING_NEEDS_EVIDENCE` / `NOT_DEFERRED_BY_ACTOR` / `REPORT_PROVENANCE_MISMATCH` / `REPORT_SUPERSEDED` / `INVALID_TICKET_ACTION_TYPE` / `HIGH_RISK_DOUBLE_CONFIRM_REQUIRED` / `REJECT_EVIDENCE_REQUIRED` / `REJECT_REVIEW_RECEIPT_REQUIRED` / `RECONCILE_EVIDENCE_UNVERIFIABLE`） | `('REVISION_CONFLICT', 409)` | `{ domainHttpStatus: 412, domainErrorCode: '<精确码>', domainMessage: '...' }` |
| `409 LEGACY_OPERATION_PAYLOAD_UNVERIFIABLE` / 同号异载荷 `409` | `('IDEMPOTENCY_PAYLOAD_MISMATCH', 409)`（注：按行 2 仅记外层拒审 `+1`，不插 rejected op） | `{ domainHttpStatus: 409, domainErrorCode: '<精确码>', ... }` |
| `403 ACTOR_REVOKED` / `403 UNSUPPORTED_LEGACY_MOBILE_WRITE` | `('ACTOR_REVOKED', 403)` / `('FORBIDDEN', 403)` | `{ domainHttpStatus: 403, domainErrorCode: '<精确码>', ... }` |
| `400` 兼容格式/重名/保留字拒码 | `('VALIDATION_ERROR', 400)` | `{ domainHttpStatus: 400, domainErrorCode: '<精确码>', ... }` |
| `422 REJECTION_RATIONALE_REQUIRED` | `('CAPABILITY_UNSUPPORTED', 422)` | `{ domainHttpStatus: 422, domainErrorCode: 'REJECTION_RATIONALE_REQUIRED', ... }` |

3. **`db/migrations/0007_desktop_hardening.sql`（PG18）& `wb30/storage/sqlite-schema.sql`（SQLite 33+14 表镜像）完整 14 张 Strictly Additive 新表清单（Role `I` 独占，零改 `0000..0006`、`W/migrations.sql` 与 `W/core/schema.sql`）**：

| # | 新表名 | 核心键与唯一约束 | 职责边界 |
|---|---|---|---|
| 1 | `wb30_operation_aliases` | `PK(deployment_id, tenant_id, actor_id, client_operation_id)`、`UNIQUE(scoped_operation_id)` | 存 `canonical_action` 与 64 位 `canonical_payload_sha256`（覆盖全 15 组矩阵 D 规范载荷）；支持新操作 `v2→v3` 只读重放与异载荷 `409` |
| 2 | `wb30_decisions` | `PK(deployment_id, tenant_id, decision_id)` | 权威决定表：5 态 `server_state`、决定级 `execution_permission`、整数 `decision_version`、`resource_revision`、`requirements_manifest_json`、`action_kind`、`report_provenance_json` |
| 3 | `wb30_decision_actor_permissions` | `PK(deployment_id, tenant_id, decision_id, actor_id)` | 单主体级撤权表（`execution_permission ∈ {'allowed','revoked'}`、`updated_at`），与 `wb30_decisions` 决定级求交集（`revoked` 绝对优先） |
| 4 | `wb30_decision_reviews` | `PK(deployment_id, tenant_id, review_id)`、`INDEX(decision_id, decision_version, manifest_sha256)` | 不可变 10 元组盲审回执：`review_mode ('offline_fixture'\|'live_heterogeneous')`、`reviewer_actor_id`、`author_actor_id`、`actual_model`、`actual_effort`、`verdict ('PASS'\|'REJECT')` |
| 5 | `wb30_external_effects` | `PK(deployment_id, effect_id)`、`UNIQUE(deployment_id, scoped_operation_id, effect_seq)` | 生产外部副作用账本（与 `wb30_outbox` 内部事件物理分表；一期预览写入恒 `= 0`），状态 `queued\|in_flight\|confirmed\|failed_terminal\|unknown_needs_reconcile` |
| 6 | `wb30_plugin_registry` | `PK(deployment_id, tenant_id, project_id, plugin_id)` | 双轨插件唯一注册表（`track: 'mcpb'\|'skill_dir'`、`installed_sha256`、`approved_tools_json`、`approved_domains_json`、`data_scope`、`status: 'enabled'\|'disabled'\|'revoked'`） |
| 7 | `wb30_consumed_tickets` | `PK(deployment_id, ticket_nonce)` | `p1tkt.v2` 单次消费防重放持久表，与表 8/9 同库单事务提交 |
| 8 | `wb30_action_confirmations` | `PK(deployment_id, confirmation_id)` | 18 字段 `binding_digest` 确认单（`status: 'pending'\|'consumed'\|'invalidated'`、`expires_at`），统一承接 `allow/confirm` 写操作 |
| 9 | `wb30_plugin_executions` | `PK(deployment_id, execution_id)`、`UNIQUE(deployment_id, scoped_operation_id)` | 一期受控写文件与 `mock://preview-sink/test` 隔离执行账，含 `writer_pid`、`writer_start_time_ns`、`writer_lease_id`、`temp_file_path`、`fencing_revoked_at`、`temp_quarantined_at`、`status`、`target_receipt_sha256` |
| 10 | `wb30_thread_queue_items` | `PK(deployment_id, tenant_id, actor_id, queue_id)`、`UNIQUE(deployment_id, scoped_operation_id)` | 写前出队建档外层队列行（`pending_dequeue\|dequeued_claimed\|cancelled_before_run\|rejected_before_run`），严分 `A1`（无 `runId`）与 `A2`（`wb30_runs` 已建档） |
| 11 | `wb30_run_reconcile_state` | `PK(deployment_id, tenant_id, run_id)` | 独立外侧运行对账表（**零修改冻结 `wb30_runs`**）：存 `reconcile_status ('active'\|'interrupted_unknown'\|'reconciled')`、`locked_for_retry`、`last_boot_generation`、`stop_failure_receipt_id`、`stop_failure_reason` |
| 12 | `wb30_personal_inbox_drafts` | `PK(deployment_id, tenant_id, actor_id, draft_client_id)` | 独立个人收件箱草稿（零绑定 `projectId`/`botId`），原样存 `body_text`、幂等防重、任务增量恒 `0` |
| 13 | `wb30_free_target_allowlist` | `PK(deployment_id, cost_policy_version, entry_id)`、`INDEX(deployment_id, status)` | 持久化由 `owner` 核准的四元组免费白名单 `(service_origin, allowed_methods_or_tools_json, compute_node_id, billing_identity)`、`status ('active'\|'expired')`，保障一期全出口 `costCents = 0` |
| 14 | `wb30_notification_dedupe` | `PK(issuer_fingerprint, tenant_id, actor_id, notif_kind, target_key, target_version)` | 按 `issuerFingerprint` 物理分区的 3 类互斥通知跨重启去重持久表（保障 AC15 重启不重发与撤权清理） |

4. **`DecisionCommitOrchestrator` 唯一写入者 7 步管道与旧入口收口（行号锚定 `@6919299e`）**：
   - 唯一执行顺序：`① 401 验签` → `②a 400 无状态格式/5 行白名单/7 词保留字/去重前重复检查/旧 displayedNotice & 未升级包硬拒` → `③ 404/403 项目读权 + owner 写权 + 决定级/单主体级撤权预拦` → `②b 400/412 提交版不可变清单唯一归题 + 全参规范载荷摘要（review_report 仅哈希 {materialId, materialVersion}；reject 独立动作禁传答案数组）` → `④ 先查 wb30_operation_aliases，未中查冻结 wb30_operations，命中迁移前无别名旧行 X 一律 409 LEGACY_OPERATION_PAYLOAD_UNVERIFIABLE` → `⑤ 按动作门禁（10 元组盲审 / reject 5 态 / adopt_report 源绑定 / 高危旧 4 字段 / 携 X-OpcOrbit-Confirm-Ticket 固定 412 INVALID_TICKET_ACTION_TYPE / resume_deferred 5 步优先级）` → `⑥ 单事务重验 + 原子落盘`。
   - **废止旧旁路（`@6919299e` 精确行号）**：废除 `R/server.ts:1430-1441`（`@0a4bbbe:1284-1294`）硬编码 `this.defaultActorId`；`R/server.ts:1087-1120,2255`（`@0a4bbbe:941-974`）未适配 mobile 写入口直接 `fail-closed`（`403 UNSUPPORTED_LEGACY_MOBILE_WRITE`）；移除 `R/server.ts:4336,4375` `try/catch` 事后同步 HOME 桥，将旧 `FileBackedDecisionStore`（`R/decision-persistence.ts`）降格为提交后只读兼容投影。

### 3.4 C3 原生 IPC 网关、二维窗口校验、微卡片协议、8 分支角色路由与二期端口契约

- **C3 零凭据原生 IPC 传输网关（闭合 `P0-2` · 废弃 loopback 代理句柄与 `get_plane1_bootstrap.session_token`）**：
  - 删除向前端返回 `session_token` 的 `get_plane1_bootstrap` 行为，提供脱敏 `get_desktop_session_state() -> SanitizedSessionView`；
  - Desktop 端通过 `6919299e:R/http-cockpit-adapter.ts:136` 已预留的 **`fetchImpl`** 注入 Tauri 原生 IPC 适配器：REST 请求走 `invoke('desktop_api_fetch', { method, path, headers, body })`；SSE 流走 `invoke('desktop_api_sse_open', { path, onEvent: Channel })` + `invoke('desktop_api_sse_close', { streamId })`；
  - Rust 侧在进入任何 IPC 命令前执行**二维窗口-命令鉴权矩阵 `verify_caller_context_for_command(&window, cmd)`（闭合 `P1-2`）**：
    - `main` 窗（仅 release `tauri://localhost` / `http(s)://tauri.localhost`，debug 加 `127.0.0.1:1420`）：仅允许 `save_verified_artifact`、`reopen_and_verify_artifact`、`inspect_capabilities`、`get_desktop_session_state`、`desktop_api_fetch`、`desktop_api_sse_open`、`desktop_api_sse_close`、`confirm_human_action`、`open_native_auth_sheet`；
    - `quick-capture` 窗（对应独立 `capabilities/quick-capture.json`）：**仅允许 `submit_quick_draft` 与 `hide_quick_capture`**，严禁调任何 `main` 命令；同步更新 `T/security.rs` `CapabilityAuditReport` 与 `T/lib.rs` 单测；
  - Rust 仅在自身内存中将已验签 `US-001` 短期断言附加至出站请求（主 WebView JS 内存与 HTTP 层明文凭据与等价句柄均为 **`0`**）；
  - `/control/v1/epoch-check` 请求/响应 Schema 与 Ed25519 验签契约定义于 **`contracts/control-plane-epoch-check.ts`**（Role `I` 维护），供自管轻量 `US-001` 与外接 `src/control-plane/control-worker.ts` 共同引用，确保 `R4-01` 零违规且小写 `tenanta:*` / 两类 `400` 行为 100% 一致（闭合 `P1-5`）。
- **Web 端全路由与双旁路封堵（闭合 `P0-2`）**：新建 `proxy.ts` + 服务端布局守卫覆盖 `/`、`/today`、`/cockpit`、`/cockpit/batch-issues`、`/cockpit/proto-ai-os`、`app/(workspace)/**`；同时关闭 `app/api/plane1/[...path]/route.plane1.ts:276` 与 `app/api/plane1/batch-issues/[...path]/route.plane1.ts:128` 两条零 Cookie 自动注 Token 旁路，缺有效 `opcorbit_session` 一律返 `401`。
- **`p1tkt.v2` 与 `ActionExecutionGate`（`T/plane1_runtime.rs` + `R/confirm-ticket.ts` + `packages/plane1-plugin-broker`）**：`p1tkt.v2` 载荷新增 `v: 2, action: 'plugin_install'|'plugin_upgrade'|'plugin_write_or_egress', actionId, operationId, target, bindingDigest (64位), permissionRevision, nonce, issuedAtMs, expiresAtMs`；4 阶段单事务执行与隔离写者租约 + `fsetxattr` 5 态对账严守矩阵 C。
- **微卡片协议与 F05 机械门禁（`T/{security.rs,card_protocol.rs}` + `tauriBridge.ts`）**：三处逐字一致主窗 CSP（`450833e9...`：仅 `frame-src 'none'` → `frame-src opcorbit-card:`，`child-src 'none'` 零改）；`card_protocol.rs` 注入 `CARD_SANDBOX_CSP`（`a2f011a0...`）；`sandbox="allow-scripts"`（禁 8 标志、禁 `srcdoc`）+ `MessageChannel` `portBinding` + 逐字段白名单序列化器 + `2000ms` 心跳看门狗强拆。
- **完整 8 分支 `Plane1HostAccess` 穷尽路由（闭合 `P1-3` · `R/client-types.ts:45` + `R/http-cockpit-adapter.ts:139-143` + `R/host-app.tsx:568-595`）**：
  - 扩展 `Ip01Role = 'owner' | 'reviewer' | 'member' | 'unauthorized'`，使 `HostAccess` 成为完整 8 分支判别联合：`waiting | error | readonly | reviewer | member | unauthorized | owner | ordinary`；
  - `R/host-app.tsx` 改用 `switch (access.kind)` 穷尽分发（含 `never` 编译期检查）：`waiting` → 核验中占位、`error` → 断连/失权可诊断页、`readonly` → `<Ip01Gate>`、`reviewer` → `<Ip01ReportPanel>`、`member` → `<RestrictedMemberGate>`（一期只读受限页 + 外层拒一切写 `403`）、`unauthorized` → `<ZeroProjectEmptyGate>`（零项目/零决定/零通知）、`owner` → `<UnifiedWorkbench storyOverlaySlot={webOnlySlot} />`、`ordinary` → **Desktop 端一律 `fail-closed` 诊断页**（严禁任何桌面态落入 `<Plane1CockpitShell>`；Web 端仅在已认证且显式 `OPCORBIT_UNIFIED_WORKSPACE=0` 安全回退时渲染既有受鉴权壳）。
- **统一双库持久化与二期执行器单写端口预留（闭合 `P0-4` · 零改 `W/core/*`）**：
  - `packages/plane1-cockpit-runtime/src/wb30/storage/adapter.ts` 定义 `Wb30PersistenceAdapter`，提供 `SqliteWalPersistenceAdapter`（Node 24 内置 `node:sqlite` `DatabaseSync` + `sqlite-schema.sql` 33+14 表镜像）与 `Postgres18PersistenceAdapter`（`db/migrations/0006_wb30_base.sql` + `0007_desktop_hardening.sql`）；
  - `packages/plane1-cockpit-runtime/src/wb30/execution/live-executor-port.ts` 仅预留二期 `LiveExecutorPort` 接口签名（`actualExecutionChannel: Exclude<Wb30ExecutionChannel, 'offline-stub'>`、`realModelCalls >= 1`、`quotaGate`、`budgetPort`、`reattachRun`），一期零实例化。

---

## §4 行为不变量与可执行 `Evals`（Code / Human · 删修必红）

### 4.1 核心行为不变量（INV-01 ~ INV-12）

| 编号 | 不可违背不变量 | 删修必红验证锚点（Code is Memory） |
|---|---|---|
| `INV-01` | 一期 `runtimeMode === 'offline_experience_preview'` 恒满足 `realModelCalls === 0`、`wb30_external_effects(prod) === 0`、`real_external_sends === 0`；`offline_fixture` 在 `live` 模式一律 `412` | 删 `runtimeMode` / `isPreviewSink` 校验 → `E01`/`E09` 必红 |
| `INV-02` | 主 WebView DOM/内存/Storage/URL/IPC/日志明文凭据与等价代理句柄 `= 0`；无有效认证或 `clean_exit_marker !== 'clean'` 时业务 DOM 与请求 `= 0`；`/api/plane1/*` 与 `/api/plane1/batch-issues/*` 无 Cookie 均 `401` | 恢复 `get_plane1_bootstrap.session_token`、留 `batch-issues` 自动注 token 或移除 `clean_exit_marker` → `E03`/`E04` 必红 |
| `INV-03` | 6 断点写锁与跨部署 `issuerFingerprint` 分区下，异部署回执/本地推算代次/错分区/控制 `401` 均不可解原部署锁 | 删 `issuerFingerprint` 或放宽分区核验 → `E04` 必红 |
| `INV-04` | 主窗 CSP 相对 `M` 唯一差异为 `frame-src opcorbit-card:`，`child-src 'none'` 零改；微卡片外联、读宿主与调用 Tauri IPC 均为 `0` | 改 `child-src` 或加 `allow-same-origin` → `E07`/`E08` 必红 |
| `INV-05` | `W/access` 禁在 `ActionExecutionGate` 单事务前提前消费；单事务回滚零半消费；阶段 B 任一层失权即 `failed_terminal` 且目标写 `= 0` | 拆双事务或跳过阶段 B 项目层重评 → `E06` 必红 |
| `INV-06` | 写文件归属仅靠隔离写者终止硬证 + 临时件封存 + `fsetxattr` 三段属性确证，禁凭前置 `stat` 或同文旧文件猜 `0`/`1` | 允许未证终止判 `absent_verified` → `E06` 必红 |
| `INV-07` | 队列写前建档 `T1 → startRun → T2` 保证仅 `T1` 前断点 1 可恢复 `A1`（`executorAcceptedCount === 0`），断点 2/3 必锁 `wb30_run_reconcile_state(interrupted_unknown)` | 恢复 `W/thread/service.ts@6919299e:1137/1658` 先调 `startRun` 再存 run → `E10` 必红 |
| `INV-08` | 单项决定撤权（决定级 ∩ `wb30_decision_actor_permissions`）全 6 类读写入口由 `DecisionVisibilityGuard` 统一拦截，IB `'hidden'` 必提升为 `serverState='revoked'`，`GET /source` 禁泄原文 | 绕过外层守卫直达 `W/home/service.ts:655` → `E11` 必红 |
| `INV-09` | 四列 `scopedOpId` 杜绝冻结 `wb30_outbox` 跨主体冲突；双层错误桥精确输出 `412`/细分码且零改 `W/core/*`；迁移前无别名旧 `IB` 行统一 `409 LEGACY_OPERATION_PAYLOAD_UNVERIFIABLE`；`review_report` 策略升版重放不误报 `409` | 删 `scopedOpId`、改冻结 `W/core` 或把 `costPolicyVersion` 混入载荷 → `E12`/`E15` 必红 |
| `INV-10` | 全量 `approve`/`adopt_report`/`reject` 必过 10 元组/依据/非作者盲审硬门禁；`reject` 禁传答案数组；`request_evidence` 原子清活跃暂缓；事务第 ⑥ 步拦截同主体并发暂缓 | 允许 `needs_evidence` 直写 `resolved` 或缺第 ⑥ 步重验 → `E11`/`E12` 必红 |
| `INV-11` | `quick-capture` 独立能力文件 + Rust 二维 `verify_caller_context_for_command` 禁调 `main` 命令；个人草稿四列主键且 `tasksDelta === 0`；通知去重跨重启持久；睡眠唤醒核验前业务请求 `= 0`；`Quit` 不误杀外接服务 | 改回单窗扁平表或跳过唤醒冻结 → `E13` 必红 |
| `INV-12` | `W/core` 6 生产核心文件 + `core.test.ts` 7/7 零漂移；`R4-01` 三方向 CI + Desktop Vite 零 `next/*` 全绿；M1–M4 任一 60s 开关回退绝不退回零 Cookie 旁路或旧双写桥 | 在 `features/` 引 `@tauri-apps/api`、`packages/plane1-*` 引 `features/` 或 Desktop Vite 混入 `next/link` → `E15`/`E01` 必红 |
| `INV-13` | 真实 macOS `.app` 的四区骨架比例（`60 / 215–228 / flex / 348` 与 `≤1020` 叠层）、浅/深双主题、宽窄窗（`1440×900` & `980×640`）及锁版原型 `hifi-v0.9.html@6981dd67` 17 项核心视觉与交互流真机实测零 P0 偏离（严禁以静态 HTML 冒充真机界面验收） | 界面错位/裁切/深色不可读、非 `owner` 漏隐顶栏节点/插件数、切项目未复位 Composer、已处理决定漏隐重置/演练开关 → `E17` 必红阻断放行 |

### 4.2 可执行 `Evals` 矩阵（对齐 `work/_templates/spec.md` §3；当前全项 `NOT RUN`）

| Eval ID | 覆盖 AC / 反例 | 阅卷官 | 环境 | 精确执行命令 / 夹具与通过阈值（期望退出码） | 自测 / 独立复验 |
|---|---|---|---|---|---|
| **E01** | AC1–2 (`X1`) | Code + Human | Real（干净无仓 Mac，自管 `node:sqlite` + 外接 PG18 双拓扑） | `node scripts/verify-desktop-dual-topology.mjs` + `pnpm --filter @opcorbit/desktop build`（验 Vite 产物零 `next/*` / `@fixtures/*`、Node 24 Sidecar 独立 JIT 签名、主二进制零 JIT）：双拓扑跑通登录→项目提交→重启读回→缺依赖/升级失败恢复→8 分支角色全表面；期望 `exit 0`，旧壳/旧 `3000` 请求 `= 0` | `NOT RUN` / `NOT RUN` |
| **E02** | AC1/4/8 (`N03`) | Code | Real（Apple Silicon 基准机，记录型号与 macOS 版本） | `node scripts/verify-desktop-perf-gates.mjs`：冷启 `3×10` 最近秩第 10 值均 `≤ 1500ms`；正常撤权清屏 `10` 次 `max ≤ 1000ms`；插件/卡故障窗 `N=30` 最近秩第 29 值 `≤ 100ms`；存全部原始时间戳，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E03** | AC3 (`X2`) | Code | Real（Mac `.app` + Next.js Web） | `pnpm vitest run tests/auth/unified-web-desktop-gate.test.ts` + Web Playwright 验 `/`, `/today`, `/cockpit`, `/cockpit/batch-issues`, `/cockpit/proto-ai-os`, `/api/plane1/*`, **`/api/plane1/batch-issues/health`（未认证直调必返 `401`）** 及 `?next=` 白名单；空 Keychain / 非法 `?next=` 业务 DOM 与请求 `= 0`，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E04** | AC4 (`X2`/`N02`) | Code | Real（Rust 单测 + 双部署本地/外接控制面） | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml revoke_lock_breakpoints clean_exit_marker` + `pnpm vitest run tests/auth/cross-deployment-revoke.test.ts`：覆盖写锁 6 断点、`clean_exit_marker=dirty` 阻断自动登录、主 WebView 零 token/零句柄、小写 `tenanta` 两组正例 + 6 项保锁负例、`403` 失权保锁、`issuerFingerprint` 跨部署隔离，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E05** | AC5–6 (`B03`) | Code | Real（`node:sqlite` + PG18 双库 + Seatbelt） | `pnpm vitest run packages/plane1-plugin-broker/tests/dual-track-install.test.ts`：`.mcpb`（MCP `2025-03-26`）与本地 `SKILL.md` 目录双轨正例 + 全部拒装码 + 更新失败保旧快照 + 撤信失效队列与未消费确认，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E06** | AC7–8 (`X3`/`X4`/`B04`/`B10`) | Code | Real（`node:sqlite` + PG18 双库 + 真实文件 `fsetxattr` + `mock://preview-sink/test`） | `pnpm vitest run packages/plane1-plugin-broker/tests/action-execution-gate.test.ts`：4 条联单 19/19 摘要与回执 + 持久表 `wb30_free_target_allowlist` 四元组拒收费/调模型 + 阶段 B 仅项目改 `deny`/仅主体失权拒执 + 阶段 C 3 组同文 12B 失联对账（前置 `stat` 保锁、暂停写者保锁→迟到 `rename` 证 `1`、终止硬证+临时件封存证 `0`），`exit 0` | `NOT RUN` / `NOT RUN` |
| **E07** | AC9 (`B05`) | Code | Real（Rust + TS 跨文件单测） | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml security::tests` + `pnpm vitest run apps/desktop/src/lib/tauriBridge.test.ts`：3 处主窗 CSP 逐字节等于 `450833e9...`、`child-src 'none'` 未改、`CARD_SANDBOX_CSP` 等于 `a2f011a0...`、4 条机械断言与白名单序列化器全绿，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E08** | AC10 (`X10` 红队 · `O04`) | Code | Real（真实 macOS WKWebView，扩展 `verify-native-tauri-webview.mjs`） | `node apps/desktop/scripts/verify-native-tauri-webview.mjs --suite microcard-redteam`：红队卡片尝试 `fetch`、读 `window.parent`/禁读字段、调 `__TAURI_INTERNALS__` 与 `webkit.messageHandlers.ipc`（实测均为 `0`）+ `while(true){}` `2000ms` 强拆 + 撤权/升版即时 `403` + 转交预览零投递，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E09** | AC13 (`N01`) | Code | Real（`node:sqlite` + PG18 双库） | `pnpm vitest run packages/plane1-cockpit-runtime/tests/wb30/n01-four-class-isolation.test.ts`：四类对象服务端分类 + `mock://preview-sink/test` 唯一五数（生产外部账 `= 0`）+ `live` 拒认夹具 `412` + `review_report` 禁升 `adopt_report`，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E10** | AC11–12 (`X7`/`X8`/`B06`) | Code | Real（`node:sqlite` + PG18 双库 + 离线执行器） | `pnpm vitest run packages/plane1-cockpit-runtime/tests/wb30/queue-t1-reconcile.test.ts`：4 入口双 Bot 双会话 + 写前 `T1 → startRun → T2` 3 崩溃断点（核独立 `executorAcceptedCount` 与独立表 `wb30_run_reconcile_state`）+ 异步停止四分支（`stopping`/`completed`/`stopped`/`stop_failed`）+ `A1/A2/B/C/D/E` 全态，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E11** | AC13–14 (`X5`/`B07`) | Code | Real（`node:sqlite` + PG18 双库，原始 HTTP 入口） | `pnpm vitest run packages/plane1-cockpit-runtime/tests/wb30/b07-revocation-and-gate.test.ts`：IB 6 态迁移（`'hidden'` 提升 `revoked`）+ 决定级/单主体级撤权 + 全 6 类读写撤权矩阵（含 `GET /decisions/:id/source` 与两条操作回执 `GET`）+ 全 `5×2` 三端同 `asOf` 投影 + `reject` 有题卡正反全例 + `resume_deferred` 5 步 + ⑤→⑥ 同主体并发暂缓 `412`，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E12** | AC13–14 (`X6`/`B08`) | Code | Real（`node:sqlite` + PG18 双库，原始 HTTP 入口） | `pnpm vitest run packages/plane1-cockpit-runtime/tests/wb30/b08-aliases-and-ledger.test.ts`：矩阵 D 原始入口 7 组全例（**含全部 15 组全长 SHA-256**、冻结 `W/core` 双层错误映射桥返精确 `412`/细分码、旧扁平重名 `400`/双点击序一致、未升级包拒收、迁移前旧无别名行 `409 LEGACY_OPERATION_PAYLOAD_UNVERIFIABLE`、`review_report` 升版重放 `200`、跨主体同 `clientOpId` 零冲突、7 种时序 5 列唯一整数分账）+ 双库 SQLite/PG18 契约一致性测试，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E13** | AC15–16 (`X8`/`B09`) | Code + Human | Real（macOS `.app` 真机） | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml native_capabilities_and_lifecycle`（含二维 `verify_caller_context_for_command` 矩阵单测）+ 真机演练脚本：快记窗独立 capability、四列个人草稿重启原样读回（`tasks=0`）、热键冲突降级托盘、`⌘W` 保活、`NSWorkspaceDidWakeNotification` 睡眠唤醒冻结重验、3 类互斥双重鉴权通知（`wb30_notification_dedupe` 重启不重发）、撤权清通知中心、`Quit` 零孤儿且外接存活，`exit 0` | `NOT RUN` / `NOT RUN` |
| **E14** | `O04` 重签矩阵 | Human + Code | Real（macOS 真机连续两次构建重签） | 连续两次同签名身份构建安装 `/Applications/OpcOrbit Desktop.app`（核主二进制零 JIT + Node 24 Sidecar 独立 JIT entitlements），验证 Keychain ACL 重签免反复弹窗与异常降级记录 | `NOT RUN` / `NOT RUN` |
| **E15** | `R4-01` & 仓门禁 (`B11`) | Code | Real（Repo CI） | `pnpm run verify:commercial-isolation && pnpm run verify:desktop-boundary && pnpm run check:engineering-os && pnpm run test:time-travel && pnpm run typecheck && pnpm run typecheck:commercial && pnpm run check:docs && gitleaks detect --source . --redact`（含 3 方向负例夹具各 `exit 1` + 正例夹具 `exit 0` + `W/core` 6 生产文件与 `core.test.ts` 7/7 零漂移复算） | `NOT RUN` / `NOT RUN` |
| **E16** | 全阶段 60s 开关回退 | Code + Human | Real（本地切换演练） | 逐阶段演练 M1–M4 运行时开关切换 + 探针核验 `≤ 60s`，验证未终结队列/待撤锁/未知效果保持锁定且 `/api/plane1/*`、`/api/plane1/batch-issues/*` 与旧双写桥均不可访问（`401`/`503`），`exit 0` | `NOT RUN` / `NOT RUN` |
| **E17** | **UI & UX 设计真机对标验收**（锁版 `hifi-v0.9.html@6981dd67` 17 项 + `O03` · **硬阻塞退出门**） | **Code + Human（独立复验 + Product 对标 + Zane 终审目检）** | **Real（真实 macOS `.app` Retina 屏幕：`1440×900` 宽窗 + `980×640` 窄窗 × 浅/深双主题）** | 扩展 `apps/desktop/scripts/verify-native-tauri-webview.mjs --suite ui-ux-parity` 实机自动校验布局几何（`60px / 215–228px / flex / 348px`、`≤1020px` 叠层、零横向溢出、元素零裁切重叠）+ 17 项交互状态流（① 四区与双主题、② 品牌+5槽/第5槽插件中心、③ 三处 BYOS/F04/F05 合规提示、④ 未登录/断连/待补撤门禁、⑤ 4角色+零授权元素隐藏、⑥ `reviewer` 独立报告页、⑦ 切号清未交保历史+草稿原文、⑧ 双轨插件 64 位指纹卡、⑨ 跨项目统一复位、⑩ 微卡片排序/联动抽屉/卸载/零投递预览、⑪ Composer 4入口与非对话禁用、⑫ 盲审/缺证禁批状态文案、⑬ 已处理态隐演练与重置键、⑭ 暂缓/补证/`verifying` 视觉分支、⑮ 原生快记悬浮窗/双灯/恢复重绘、⑯ 配额复位、⑰ 巡检与节点入口隐藏）+ **交付全套 Retina 真机对比截图集（宽窄×双主题×关键态）**，须无任何 P0 视觉/交互偏离方算 `exit 0` | `NOT RUN` / `NOT RUN` |

---

## §5 独立并发切片 DAG、允许写路径与共享文件唯一写入者（Role `I`）

### 5.1 三段合流门禁与无死锁并发切片 DAG

```mermaid
flowchart LR
  G0["Gate 0（可选 · 锁版且获 Zane 授权后）<br/>D0: 纯 src-tauri 原生底座与二维校验骨架<br/>(零触共享协议/前端/WB30)"]
  G1["Gate 1（硬前置 · 缺一停线）<br/>1. PR #18 已合 8faba325 ✅<br/>2. PR #19 状态核定<br/>3. Item 130 wb30-be-c3@6919299e 分批合入 main<br/>4. Role I 落盘 db/migrations/0006_wb30_base.sql<br/>5. 重锁 W/core 6生产+core.test.ts 7/7 零漂移(T1定8/8)+主仓快进"]

  subgraph M1["M1 · 认证收口与自包含宿主"]
    M1P["M1-Prep-Front (模块3前置)<br/>UnifiedWorkbench 抽 storyOverlaySlot<br/>切断 next/* 与 @fixtures/*"]
    M1A["M1-Auth (模块4+Role I)<br/>proxy.ts + 封双零Cookie旁路<br/>contracts/epoch-check + login?next"]
    M1B["M1-Desktop (模块5)<br/>IPC fetchImpl/SSE + 独立JIT Sidecar<br/>Vite直编 + 6断点/哨兵锁"]
  end

  subgraph M2["M2 · 双库持久化 + B07/B08 + 写前队列"]
    M2A["M2-CoreBE (模块2+Role I)<br/>0007 14表 + node:sqlite 33+14镜像<br/>DecisionVisibilityGuard + Orchestrator<br/>W/core双层错误桥 + T1→startRun→T2"]
    M2B["M2-Front (模块3)<br/>8分支角色路由 + 问候/计数<br/>QueuedComposer + 抽屉门禁"]
  end

  subgraph M3["M3 · 插件 Broker + p1tkt.v2 + 微卡片沙盒"]
    M3A["M3-Broker (模块6+模块2 confirm-ticket)<br/>packages/plane1-plugin-broker<br/>ActionExecutionGate + p1tkt.v2 + 持久四元组白名单"]
    M3B["M3-Card (模块5)<br/>opcorbit-card:// + 唯一F05差异<br/>MessageChannel窄桥 + 2000ms看门狗"]
    M3C["M3-Front (模块3)<br/>解锁第5槽插件中心 + 微卡片挂载与转交预览"]
  end

  subgraph M4["M4 · 原生四件套与无仓真机总回归"]
    M4A["M4-Native (模块5+模块3)<br/>托盘红点 + 独立快记窗 + ⌘W保活<br/>3类去重通知 + 睡眠唤醒重验"]
    M4B["M4-Accept<br/>全量 E01–E16 + 外循环独立复验"]
  end

  G0 --> M1B
  G1 --> M1P
  G1 --> M1A
  M1P --> M1B
  M1A --> M2A
  M1B --> M2A
  M2A --> M2B
  M2B --> M3A
  M2B --> M3B
  M3A --> M3C
  M3B --> M3C
  M3C --> M4A
  M4A --> M4B
```

- **并发与防撞规则**：仅 **写集 100% 物理不相交** 的兄弟切片可并发（`M1-Prep-Front` ∥ `M1-Auth`；`M1-Auth` ∥ `M1-Desktop`；`M3-Broker` ∥ `M3-Card`）；凡触及模块 3（`app/cockpit/UnifiedWorkbench.tsx`）或 Role `I` 独占文件的任务**严格串行**，冲突停线仲裁人为 **`bot:Orca's CoS` + Role `I`**。

### 5.2 完整六模块单写责任矩阵（覆盖全部必改/新建路径与 `AGENTS.md` 角色委托）

| 模块 | 精确允许写路径（100% 覆盖本蓝图全部改动与新建测试） | `Item 130` 合入前唯一写入者 | `Item 130` 合入后唯一写入者 | 硬边界与 `AGENTS.md` 角色对齐 |
|---|---|---|---|---|
| **模块 1 · 冻结契约、根配置与 CI 规则** | `packages/plane1-cockpit-runtime/src/wb30/core/*`、`db/migrations/0006_wb30_base.sql`、`db/migrations/0007_desktop_hardening.sql`、`contracts/**`（含新建 `contracts/control-plane-epoch-check.ts`）、`package.json`、`pnpm-lock.yaml`、`tsconfig.json`、`next.config.ts`、`vitest.config.ts`、`packages/plane1-isolation-and-bots/src/isolation/rules.ts`、`packages/plane1-isolation-and-bots/src/cli/verify-plane-isolation.ts`、`scripts/verify-commercial-isolation.mjs`、`scripts/verify-desktop-boundary.mjs`、`scripts/verify-desktop-dual-topology.mjs`、`scripts/verify-desktop-perf-gates.mjs`、`work/opcorbit-mac-v0.1/**` | **Role `I` 独占** | **Role `I` 独占**（串行 Merge Queue） | `W/core` 6 生产核心文件 + `core.test.ts` 7/7 零修改（`test-harness.ts` 依 T1 重锁 8/8）；`0000..0005` 与 `W/migrations.sql` 零修改；仅追加 Strictly Additive DDL |
| **模块 2 · WB30 后端与运行时** | `packages/plane1-cockpit-runtime/scripts/start-host.ts`、`packages/plane1-cockpit-runtime/src/{server.ts,host-app.tsx,http-cockpit-adapter.ts,ip01-preview.ts,confirm-ticket.ts,client-types.ts,decision-persistence.ts}`、`packages/plane1-cockpit-runtime/src/decision-orchestrator/**`、`packages/plane1-cockpit-runtime/src/wb30/{index.ts,storage/**,execution/**,home/**,thread/**,access/**,directory/**,evidence/**,role/**,model/**,knowledge/**}`、`packages/plane1-cockpit-runtime/tests/wb30/**` | **CoS `Item 130`**（`wb30-be-c3`） | **Mac `M2-CoreBE` 单写车道**（`M3` 仅串行追加 `confirm-ticket.ts` `p1tkt.v2`） | 合入前 Mac 侧零写入；`W/storage/sqlite-schema.sql` 镜像 33+14 表；`W/execution/**` 一期仅留接口零实例化；禁另造权限表 |
| **模块 3 · 新版工作台前端** | `app/cockpit/{page.plane1.tsx,CockpitClientHost.tsx,layout.plane1.tsx,UnifiedWorkbench.tsx,workbench.css,stories/Workflow.tsx}`、`features/{shell,today,assignment,administration}/wb30/**`、`packages/plane1-cockpit-ui/**`（`QueuedComposer.tsx`、`NeedsYouDecisionCard.tsx`、`types.ts`） | **CoS `Item 130`**（`wb30-be-c3`） | **单一串行前端车道**（`M1-Prep-Front → M2-Front → M3-Front → M4` 严禁并发） | 严禁两路同改 `UnifiedWorkbench.tsx`；严守 `R4-01`：`features/**` 零引 `packages/plane1-*` 与 `@tauri-apps/*` |
| **模块 4 · 认证、控制面与 Web 门禁** | `proxy.ts`（新建）、`app/api/plane1/[...path]/route.plane1.ts`、`app/api/plane1/batch-issues/[...path]/route.plane1.ts`、`app/cockpit/batch-issues/page.plane1.tsx`、`app/cockpit/proto-ai-os/page.plane1.tsx`、`app/api/v1/session/route.ts`、`src/http/auth-context.ts`、`app/(auth)/*`、`app/(workspace)/*`、`src/control-plane/`（按 `AGENTS.md` §2 委托 Role `P-ctrl` 仅新增签名 `/control/v1/epoch-check` 端点）、`tests/auth/**` | 保持 `origin/main` | **Mac `M1-Auth` 单写车道**（`src/control-plane/` 须符合 Role `P-ctrl` 边界） | 同步封堵两条零 Cookie 自动注 token 旁路；保障 Web `/login → /today` 与 `/cockpit` 回归；禁放宽 `control-worker.ts` 分区 Schema |
| **模块 5 · Mac 原生宿主** | `apps/desktop/**`（含 `src-tauri/src/**`、`src-tauri/capabilities/{default.json,quick-capture.json}`、`src-tauri/entitlements/**`、`src/**`、`vite.config.ts`、`scripts/verify-native-tauri-webview.mjs`） | `D0`（仅锁版且获 Zane 开工授权后可做纯原生骨架） | **Mac 原生车道 `W2-M1`**（`M1-Desktop → M3-Card → M4-Native` 串行） | 唯一允许引入 Tauri 插件与 `@tauri-apps/*` 的目录；主二进制零 JIT Hardened Runtime，Node 24 Sidecar 独立签名 JIT entitlements；禁放宽 release Origin 或 `child-src 'none'` |
| **模块 6 · 隔离插件 Broker** | `packages/plane1-plugin-broker/**`（含 `packages/plane1-plugin-broker/tests/**`） | 无 | **Mac `M3-Broker` 单写车道** | 复用 `W/access` 只读评估、`sandbox-profiles.ts` 与 `egress-proxy.ts`；严禁反向 import `app/**`、`features/**`、`apps/**` |

- **阶段退出门总览（对应 `v1.3 §5.2`）**：
  - `M1` 过 `E03` + `E04` + `E01(启动/握手/Vite零next/8分支角色)` + `E15(R4-01)`；
  - `M2` 过 `E01(完整重启读回)` + `E10` + `E11` + `E12(含双库一致性)` + `E09(纯决定与存储夹具)` + **`E17(四区骨架/双主题/宽窄窗/角色态/Composer/决定抽屉真机视觉与交互对标)`**；
  - `M3` 过 `E05` + `E06` + `E07` + `E08` + `E09(隔离组合 mock://preview-sink/test)` + **`E17(第5槽插件中心/微卡片排序联动/转交零投递预览真机视觉与交互对标)`**；
  - `M4` 过 `E13` + `E14` + `E02(N03 性能)` + `E15(全仓 CI)` + `E16(60s 回退)` + **`E17(原生快记窗/托盘/通知 + 17/17 全量真机 UI & UX Retina 对比截图集经 Product 与 Zane 目检过关)`** + **干净无仓 Mac 真机全量 `AC1–AC16` 总回归**。

---

## §6 风险分级、60s 安全开关回滚、仓内 `work/<slug>/` 同步与止损规则

### 6.1 风险分级与须呈 Zane 确认的 3 项架构/调度取舍（中性陈述，不越权代决）

| 风险 / 取舍项 | 级别 | 现状与选项（中性陈述） |
|---|---|---|
| **T1 · `wb30-be-c3@6919299e` 中 `W/core/test-harness.ts` `+17/-1` 基线确认** | 中 | 实测 `Item 130` 最新候选 `6919299e` 仅改了测试宿主 `test-harness.ts`（`realModelCallCount` + `listAllOutboxEvents()`），6 个生产核心文件 + `core.test.ts` 保持 7/7 零漂移。**选项 A**：以 `Item 130` 最终合入 `origin/main` 的精确提交重算 8 文件基线并锁定零漂移；**选项 B**：要求 `Item 130` 将该测试辅助变更移出 `W/core/` 后再合入。 |
| **T2 · Gate 0（纯 `src-tauri` 原生骨架）是否先于 `Item 130` 合入启动** | 中 | `apps/desktop/**` 与 `Item 130` 写集交集为 `0`。**选项 A**：等 `Item 130`（`PR1a/1b/2/3`）合入 `origin/main` 完成 Gate 1 后统一从 M1 开工（零返工、节奏最稳）；**选项 B**：签核本 `plan.md` 后即刻先行 `D0`（纯 `src-tauri` 打包/Keychain/二维校验/托盘/快捷键骨架，不碰共享协议），`Item 130` 合入后直入 M1。 |
| **T3 · `O04` 固定签名证书身份 & Node 24 Sidecar / WKWebView 真机探针处置** | 高 | ① 固定签名身份选「本机 Apple Development 证书（内部自用快验）」或「Developer ID Application 证书（长期可分发）」；两种证书均须执行独立签名的 Node 24 Sidecar（最小 V8 JIT entitlement）与零 JIT 主 Tauri 二进制；② 若 M3 真机实测 macOS 13–15 WKWebView 发生 `child-src 'none'` 误拦 `opcorbit-card:` 或 `while(true){}` 同进程阻塞主窗超 `100ms`，按红线**自动 `fail-closed` 停用任意脚本微卡片并退回 Product/Zane 重审**（绝不私自放宽 `child-src` 或降级验收标准）。 |

### 6.2 M1–M4 60 秒安全开关回滚（不可回退前向安全基线 PR · 零违背禁退红线）

- **全阶段共通禁退红线（闭合 `P0-5`）**：
  - **`M1-Auth`（封堵 `/api/plane1/*` 与 `/api/plane1/batch-issues/*` 双零 Cookie 旁路及 `/` 合成 SSR）与 `M2-SingleWriter/Guard`（废除 `R/server.ts@6919299e` 双写桥、`defaultActorId`、mobile 未适配写与 `GET /source` 撤权泄漏）均为不可 `git revert` 的前向安全基线 PR**，严禁通过 `git revert` 倒退回 `6919299e` 既有漏洞；
  - 全部新增 DDL 为 Strictly Additive，回退期间未终结队列、`pending_revoke.json` 与 `unknown_needs_reconcile` 均保持只读锁定不丢不重派。

| 阶段 | 60s 安全回滚操作（严格走运行时开关；仅纯增量 M3/M4 特性可辅以单 PR revert） | 安全回退目标与验证探针（须在 `≤ 60s` 内通过） |
|---|---|---|
| **M1** | 运行时开关：`OPCORBIT_DESKTOP_UNIFIED_SHELL=0`（Rust 宿主读取并经 `get_desktop_session_state()` 下发，重启 `.app` 生效；**严禁 revert `M1-Auth`**） | 桌面退回受鉴权保护的最小诊断/维护页（`fail-closed`）；Web 保持 `/login` 强制门禁 + `/today` 正常可用；探针：无 Cookie 调 `/api/plane1/health` 与 `/api/plane1/batch-issues/health` 均必返 `401`、`curl /` 重定向 `/login` |
| **M2** | 运行时开关：`OPCORBIT_UNIFIED_WORKSPACE=0` + `OPCORBIT_WB30_WRITE_MAINTENANCE=1`（**严禁 `git revert <M2_MERGE_SHA>`**） | Web 退回既有受鉴权旧壳；服务端维护拦截器对**全部决定写入口（含旧 `/api/plane1/decisions/*/submit`、mobile 与 WB30）统一返回 `503 WRITE_MAINTENANCE_MODE`**，只读核查与已有审计/别名全保留，绝不恢复旧双写桥；探针：尝试向旧提交端点发写请求必返 `503` |
| **M3** | 运行时开关：`OPCORBIT_ENABLE_PLUGINS=0 OPCORBIT_ENABLE_SCRIPT_CARDS=0`（热切换，或仅 revert 纯增量 M3 插件/卡片 PR，保留 M1/M2 安全基线） | 立即停杀全部插件子进程并卸载全部 `opcorbit-card:` iframe，主窗对话与首页 100% 正常；探针：活跃插件子进程 `= 0`、`opcorbit-card://` 返回 `403`、已装插件快照只读封存不删 |
| **M4** | 运行时开关：`OPCORBIT_ENABLE_NATIVE_EXTRAS=0`（或仅 revert 纯增量 M4 原生四件套 PR） | 注销全局快捷键与通知投递、恢复显式关闭确认（仅停自管进程，外接服务存活）；探针：`wb30_personal_inbox_drafts` 与 `wb30_notification_dedupe` 仍可只读核验零丢失、无孤儿托管进程 |

### 6.3 仓内 `work/opcorbit-mac-v0.1/` 同步要求（遵守 `check-engineering-os.mjs:200-234` 机械硬限）
- 本轮为纯只读 `Plan` 阶段，暂未向目标仓写入任何文件；
- 经 R2 复审与 Zane 拍板、进入 `Build` 阶段前，由 **Role `I`** 在 `zanehu-ai/opcorbit-harness` 中分配并落盘：
  - `work/opcorbit-mac-v0.1/intent.md`（从锁版 `intent-and-spec-v1.3.md` 提炼纯业务问题域，严格满足 `scripts/check-engineering-os.mjs:200-234` 机械硬限：**`<= 80` 物理行、必含 5 个标准章节、零 SQL DDL/API 实现细节**）；
  - `work/opcorbit-mac-v0.1/spec.md`（严格满足 `check-engineering-os.mjs`：**前 40 行内必含 `## 0. Policy Conflicts & Areas of Concern`、零 `Status: BLOCKED`**，登记唯一 F05 差异 `Status: RESOLVED` 及 Zane 签核引用、系统契约、E01–E16 Evals 与七项原则回执表）；
  - `work/opcorbit-mac-v0.1/plan.md`（与本文件逐字节同步并核对 SHA-256），确保 `pnpm run check:engineering-os` 与 `pnpm run check:docs` 全绿。

### 6.4 外循环复审止损规则与下游 `6+2` 交接契约
- **复审硬止损**：本 `plan.md` 外循环只读复审**硬上限 2 轮**（R1 查出 `5 P0 + 6 P1 + 5 P2` 均已于本 `v1.1` 闭环；即将发起 **R2 终轮复核**，R2 满轮无论结论如何立即停表呈报 Zane，绝不陷入文字死循环）；当前遵循 Zane `2026-12-31 17:26 CST` 额度指令使用冷启隔离 Antigravity Gemini 席位并显式声明**同家族隔离复审、非跨家族异构**。
- **下游 `6+2` 字段交接契约（经 Zane 拍板后发送 `bot:Orca's CoS` 排重转 `bot:Engineer`）**：
  1. `repo`：`zanehu-ai/opcorbit-harness`（以 Gate 1 核实后的精确 `origin/main` SHA 为准）
  2. `goal`：按 Gate 2（`M1-Prep-Front + M1 → M4`）分阶段落地 OpcOrbit Desktop 一期离线体验预览与统一架构硬化
  3. `scope_and_write_paths`：按 §5.2 完整六模块单写矩阵与当前批次独占写路径（严禁越界）
  4. `invariants_and_constraints`：INV-01 ~ INV-12、9 条已拍板边界、零改 `W/core` 6 生产核心文件与 `0000..0005` / `W/migrations.sql`、`R4-01` 三方向隔离
  5. `acceptance_and_evals`：对应阶段退出门 `E01–E17`（含 **`E17` 对标 `hifi-v0.9.html@6981dd67` 17 项 UI/UX 真机交互与宽窄×双主题 Retina 截图目检硬门禁**、删修必红测试、`check:engineering-os`、`test:time-travel`、`gitleaks=0` 与 60s 开关回退演练）
  6. `non_goals_and_redlines`：一期不接真实模型与真实盲审、零放宽 `child-src 'none'`、零生产外发、禁 revert 前向安全基线 PR、禁合并/推未批准 PR
  7. **`lane`**：`L2`（通道 2 `Spec & Evals-Driven`）
  8. **`upstream_lock`**：`intent_spec=intent-and-spec-v1.3.md@8cc97986 + hifi=opcorbit-mac-hifi-v0.9.html@6981dd67 + plan=external-lock://architect/opcorbit-mac-v0.1/plan.md@<实算sha8>`
