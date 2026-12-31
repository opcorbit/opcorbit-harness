## 0. Policy Conflicts & Areas of Concern

> [!CAUTION]
> 以下所有政策冲突与架构取舍均已完成裁决并标注 `Status: RESOLVED`；涉及放宽 `child-src 'none'`、开启一期真实外部模型/付费出口或对外交付客户时，须立即停线并重新呈报 Role `I` 与产品负责人裁决。

### C01 唯一 F05 主窗 CSP 差异（隔离任意脚本微卡片承载）

Status: RESOLVED

- 规则来源：`docs/M0-SPEC.md`（F05 主窗严控 CSP）；上游锁版 `intent-and-spec-v1.3.md@8cc97986` §I4 & `plan.md@6fa4e0ce` §2.2 ADR-4。
- 影响：原主窗策略 `frame-src 'none'; child-src 'none'` 完全禁止加载微卡片子帧；放宽 `child-src` 会扩大 Worker/子上下文风险。
- A：维持 `frame-src 'none'`，放弃任意脚本微卡片。
- B：仅将三处主窗 CSP 真源中唯一一条指令 `frame-src 'none'` 调整为 `frame-src opcorbit-card:`，`child-src 'none'` 与其余全部指令零改动；微卡片强制由 Rust 自定义协议 `opcorbit-card://<card-nonce>` 返回完整 `CARD_SANDBOX_CSP`（`connect-src 'none'`）并施加 `sandbox="allow-scripts"`（禁 8 标志、禁 `srcdoc`）与 `2000ms` 看门狗；若 macOS 13+ WKWebView 实机因 `child-src 'none'` 拦截则自动 `fail-closed` 停卡保对话并退审。
- 裁决：采用 B（经产品负责人 `e3385` 与蓝图全项签核确认，由 `E07`/`E08` 机械断言与真机 WKWebView 红队验证）。

### C02 `Permissions-Policy: microphone=(self)` 与六端设计宪法 v0.2 尺寸及第五槽对齐

Status: RESOLVED

- 规则来源：`next.config.ts` 原安全头（`microphone=()`）；产品负责人 `e3677` 批复；《六端设计宪法 v0.2》（`@052ac958`）§2–§3。
- 影响：Mac 旧原型第 5 槽称「插件中心」且主卡展示 64 位指纹、尺寸为 `60 / 215–228`；宪法 v0.2 统一第 5 槽为「功能中心」、校验指纹移至可展开「核验详情」、桌面左栏 `64px` / 二级树 `224px`、移动断点 `<768px` / 底栏硬上限 `4` 格，且网页语音需同源麦克风权限。
- A：保留旧 `microphone=()` 与 Mac 独立旧尺寸/旧命名，造成双端视觉与文案分裂。
- B：依 `e3677` 批复在 `next.config.ts` 将 `Permissions-Policy` 精确更新为 `camera=(), microphone=(self), geolocation=()`（其余安全头零松动），并通过 Role `I` 单源 `contracts/design-tokens.ts` 与 `contracts/ui-copy-guard.ts` 统一 `64px / 224px`、浅白靛蓝双主题、5 色中文岗位徽章与第 5 槽「功能中心」（64 位指纹进「核验详情」）。
- 裁决：采用 B（由 Role `I` 在 Gate 1 `PR-G1` 落盘单源契约与 `next.config.ts` 门禁测试，后续 `M1-Prep-Front` / `M2-Front` / `M3-Front` 统一消费）。

## 1. System Boundaries & State

- **意图与蓝图锚点**：见 [同目录意图](intent.md) 与 [同目录脱敏蓝图](plan.md)（外部权威版 SHA-256：`6fa4e0cefa82202774f46804f62ac58427859ee4d5427220b12bd9a84bcbc532`）。
- **一期运行模式互斥**：`runtimeMode = 'offline_experience_preview'` 恒满足 `realModelCalls === 0`、`wb30_external_effects(prod) === 0`、`real_external_sends === 0`、`costCents === 0`；二期 `live` 拒绝继承离线夹具回执（`412`）。
- **双拓扑统一持久化**：自管采用预编译 `start-host.mjs` + 独立 JIT 签名 Node 24 Sidecar + 内置 `node:sqlite` WAL（镜像 33+14 表）+ 轻量本地 `US-001`；外接连外部 `US-001` + PostgreSQL 18（`0006_wb30_base.sql` + `0007_desktop_hardening.sql`）。
- **冻结与防撞红线**：`packages/plane1-cockpit-runtime/src/wb30/core/*`（8 文件）+ `tests/wb30/core/core.test.ts` 共 9 文件严格零修改；`db/migrations/0000..0005` 与 `W/migrations.sql` 严格零修改；Gate 0（`PR #22` `apps/desktop/**`）与 Gate 1（`PR-G1`）写集零重叠。

## 2. Contracts & Edge Cases

- **统一认证与控制面**：Web 新建 `proxy.ts` + 服务端布局守卫并双封 `/api/plane1/*` 与 `/api/plane1/batch-issues/*` 零 Cookie 自动注 Token 旁路；Desktop 经 Tauri 原生 IPC `fetchImpl` + `Channel` SSE 实现主 WebView 零明文凭据；`/control/v1/epoch-check` 由 `contracts/control-plane-epoch-check.ts` 统一定义（小写 `tenanta:*`、两类 `400` 校验与 Ed25519 规范验签）。
- **撤权与单写闭环**：`DecisionVisibilityGuard` 统守 6 类读写入口（含 IB `'hidden'` 提升 `revoked`）；`DecisionCommitOrchestrator` 经 51 字符 `scopedOpId` 与冻结 `W/core` 双层错误映射桥执行 7 步唯一写入与事务第 ⑥ 步并发重验。
- **插件、微卡片与原生四件套**：双轨（`.mcpb` + `SKILL.md`）+ 四元组 `wb30_free_target_allowlist` + 单事务 `p1tkt.v2`；`opcorbit-card://<card-nonce>` + `MessageChannel` 白名单窄桥；`capabilities/{default,quick-capture}.json` + 二维 `verify_caller_context_for_command`。

## Evals

> 当前全部运行态验收项均诚实标记为 `NOT RUN`（待 Gate 2 各阶段实施完成后实机逐项执行并由独立复验方核签）。

| Eval ID | 覆盖范围 | 阅卷官 | 环境 | 核心断言与退出码 | 实现方自测 | 独立方复验 |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | AC1–2 双拓扑启动/重启读回/8 角色 | Code + Human | Real（干净无仓 Mac） | Vite 零 `next/*`、主程序零 JIT / Sidecar 独立 JIT、双拓扑全链路，`exit 0` | NOT RUN | NOT RUN |
| E02 | AC1/4/8 性能最近秩门禁（N03） | Code | Real（Apple Silicon） | 冷启 `3×10` p95 `<= 1500ms`、撤权清屏 `max <= 1000ms`、故障窗 p95 `<= 100ms`，`exit 0` | NOT RUN | NOT RUN |
| E03 | AC3 统一 Web/Desktop 认证门禁 | Code | Real（Mac + Next.js） | 双零 Cookie 旁路直调返 `401`、空 Keychain 业务 DOM/请求 `= 0`，`exit 0` | NOT RUN | NOT RUN |
| E04 | AC4 6 断点写锁与跨部署补撤 | Code | Real（Rust + 双控制面） | `clean_exit_marker=dirty` 阻自动登录、小写 `tenanta:*`、跨部署防串锁，`exit 0` | NOT RUN | NOT RUN |
| E05 | AC5–6 双轨插件审核/更新/撤信 | Code | Real（SQLite + PG18 + Seatbelt） | `.mcpb` + `SKILL.md` 正反例、失败保旧快照、撤信失效队列，`exit 0` | NOT RUN | NOT RUN |
| E06 | AC7–8 四元组零付费与单事务 `p1tkt.v2` | Code | Real（双库 + `fsetxattr`） | 4 条联单 19/19、阶段 B 失权拒执、阶段 C 3 组同文 12B 归属对账，`exit 0` | NOT RUN | NOT RUN |
| E07 | AC9 唯一 F05 差异与 `CARD_SANDBOX_CSP` | Code | Real（Rust + TS 单测） | 三处主窗 CSP 字节一致、`child-src 'none'` 未改、白名单序列化器全绿，`exit 0` | NOT RUN | NOT RUN |
| E08 | AC10 隔离脚本微卡片红队与零投递 | Code | Real（macOS WKWebView） | 外联/读宿主/IPC `= 0`、`2000ms` 死循环强拆、转交零投递，`exit 0` | NOT RUN | NOT RUN |
| E09 | AC13 N01 四类对象与隔离组合五数 | Code | Real（SQLite + PG18） | `mock://preview-sink/test` 唯一五数、生产账 `= 0`、`live` 拒认夹具 `412`，`exit 0` | NOT RUN | NOT RUN |
| E10 | AC11–12 4 入口排队与 `T1→startRun→T2` | Code | Real（双库 + 离线执行器） | 3 崩溃断点与 `wb30_run_reconcile_state`、异步停止四分支全绿，`exit 0` | NOT RUN | NOT RUN |
| E11 | AC13–14 B07 单项撤权与 `5×2` 投影 | Code | Real（双库原始 HTTP） | IB `'hidden'` 提升、6 类撤权矩阵、`reject` 与第 ⑥ 步并发暂缓 `412`，`exit 0` | NOT RUN | NOT RUN |
| E12 | AC13–14 B08 `scopedOpId` 与双层错误桥 | Code | Real（双库原始 HTTP） | 15 组载荷摘要、零改 `W/core` 精确 `412`、旧无别名行 `409`、双库一致，`exit 0` | NOT RUN | NOT RUN |
| E13 | AC15–16 原生四件套与二维窗口校验 | Code + Human | Real（macOS `.app`） | `quick-capture` 独立能力、四列草稿、`⌘W` 保活、睡眠重验、去重通知，`exit 0` | NOT RUN | NOT RUN |
| E14 | O04 固定证书重签与 Keychain ACL | Human + Code | Real（macOS 真机） | 连续两次同身份重签安装，验证 Keychain ACL 矩阵与 Sidecar JIT 启动，`exit 0` | NOT RUN | NOT RUN |
| E15 | R4-01 三方向 CI、冻结守卫与全仓门禁 | Code | Real（Repo CI） | 三方向负控夹具 `exit 1` + 正控 `exit 0`、`W/core` 9 件零漂移、0 密钥泄漏，`exit 0` | NOT RUN | NOT RUN |
| E16 | 全阶段 60s 安全开关回退演练 | Code + Human | Real（本地切换） | 运行时开关 `<= 60s` 生效且不回退安全基线，旧旁路/双写桥不可达，`exit 0` | NOT RUN | NOT RUN |
| E17 | UI & UX 宽窄窗×双主题真机对标（硬阻塞） | Code + Human | Real（Retina `.app`） | `1440×900` & `980×640` × 浅/深双主题 17 项交互流零 P0 偏离，`exit 0` | NOT RUN | NOT RUN |

## 4. Seven Principles Alignment

| 原则 | 具体做法与证据或 Eval ID |
| --- | --- |
| Poteto Pyramid | Layer 1 互斥模式/契约/14 新表 + Layer 2 三方向 CI/9 件冻结守卫/CSP 断言 + Layer 3 单事务/沙盒/红队（`E01–E17`）。 |
| Code is Memory | 全部不变量 `INV-01 ~ INV-13` 均绑定删修必红自动化测试与可复跑 CLI 命令。 |
| Shift Left | Gate 1 先冻结 `0006`、9 件基线、4 份纯契约与机械门禁，再进入并行实施车道。 |
| Verification-first | `E01–E17` 先锁定输入、反例、环境与阈值，当前诚实标 `NOT RUN`。 |
| Inner / Outer Loop | 实现方自测与异构/隔离只读外循环分列记录，R1/R2 2 轮硬止损留痕。 |
| Skill-based Orchestration | 严格按 `AGENTS.md` 六模块独占前缀与 Role `I` 串行队列分派。 |
| Three Elemental Skills | 回链同目录 `intent.md` §5 并在 `plan.md` §2.2 完整呈现 6+2 ADR 论证。 |
