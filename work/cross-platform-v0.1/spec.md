## 0. Policy Conflicts & Areas of Concern

> [!CAUTION]
> 以下跨端政策冲突、业务批复、防撞铁律与审后诚实结转项均已完成登记并标注 `Status: RESOLVED`；涉及新增迁移号冲突、放宽 `child-src 'none'` 或更改浏览器 BFF 缺 Cookie `401` 铁律时，须停线交 Role `I` 重审。

### C01 产品负责人五项批复（`e3655 / e3677 / e3682 / e3691` & 全量六端总目标）

Status: RESOLVED

- 规则来源：产品负责人 `2026-12-31` 跨端与功能中心系列拍板（`e3655`、`e3677`、`e3682`、`e3691`）及《六端设计宪法 v0.2》（`@052ac958`）。
- 影响：统一六端全量分梯队实施路线（Wave 1 Mac+Web → Wave 2 Win ∥ H5/PWA → Wave 3 iOS+Android）、单源浅白靛蓝双主题与 5 色中文岗位徽章、第 5 槽「功能中心」与极简短词、64 位校验指纹移至「核验详情」、`next.config.ts` `Permissions-Policy: microphone=(self)` 与一期离线演示安全底线。
- A：沿用多套局部 CSS 变量、旧「插件中心」/工程黑话文案与旧 `microphone=()` 头，导致多端返工。
- B：在 Gate 1（`PR-G1`）由 Role `I` 一次落盘 `contracts/{design-tokens,platform-capability,ui-copy-guard,control-plane-epoch-check}.ts`、`next.config.ts` 与确定性生成器/三方向守卫，确保后续 Wave 1–3 同源消费零分叉。
- 裁决：采用 B（已依 `e3655/e3677/e3682/e3691` 全部锁定，`T5`/`T6` 细分档位留待 Wave 2/3 工程补齐可验证分级后再单独呈报，不阻塞 Gate 1 与 Wave 1 实施）。

### C02 CoS 防撞铁律 `R1–R4`（零桌面碰撞与单写队列）

Status: RESOLVED

- 规则来源：`AGENTS.md` §2（41+1 角色独占前缀与 Role `I` 单写权）；CoS 跨车道防撞铁律 `R1–R4`。
- 影响：在途 `PR #22`（Gate 0 `D0`）独占 `apps/desktop/**`，同时 Mac 与跨端后续波次共用 `db/migrations/` 与 `W/core`。
- A：在 Gate 1 中顺手修改 `apps/desktop/**` 或旧迁移文件，引发多分支合并冲突与安全回退风险。
- B：严格执行 `R1`（锁死 `db/migrations/0006_wb30_base.sql`，零改 `0000..0005` 与 `W/migrations.sql`）、`R2`（冻结 `W/core` 8 源码 + `core.test.ts` 共 9 文件精确 SHA-256 零修改）、`R3`（零触碰后续切片 `app/**`/`features/**`/`src/**`）、`R4`（100% 零触碰 `apps/desktop/**`）。
- 裁决：采用 B（由本 PR 机械门禁与 `git diff` 零命中实证把关）。

### C03 R2 终轮盲审诚实口径（`096c399b`）与 `Omission Slot (N–P)` 结转账

Status: RESOLVED

- 规则来源：R2 跨家族异构终审 `plan-review-r2.md@096c399b`（`REVISE · 8 CLOSED / 12 PARTIAL / 0 OPEN · 3 P0 / 10 P1 / 3 P2`）与 2 轮硬止损规则。
- 影响：禁止将停表后按 R2 补齐合同的 `plan.md v1.2` 虚报为「已过 R3 PASS」，且须将 `Omission Slot (N–P)` 带入 Build 交接与机械检查。
- A：忽略 R2 残余记录或将仓内副本自身 SHA-256 回填正文导致哈希自引用循环。
- B：诚实记录 `plan.md v1.2` 为 R2 2/2 停表后逐项补齐 `A–P`（`P0 A–C`、`P1 D–M`、`P2 N–P`）的工程定稿且未经 R3 复审；逐条落实 `Omission Slot (N–P)`（`N` 精确 9 件冻结清单与三基线 CSP 坐标、`O` 原生桥单帧/总积压字节背压与密钥密文分离、`P` 本 `spec.md` 独立 `## Evals` 节 + `plan.md` 仅记外部权威哈希 + 独立 `hash-index.json` 并列登记外部与仓内落盘 SHA-256）。
- 裁决：采用 B（由 `hash-index.json` 自动化一致性单测与 `check:engineering-os` 机械守护）。

## 1. System Boundaries & State

- **意图与蓝图锚点**：见 [同目录意图](intent.md)、[同目录脱敏蓝图](plan.md)（外部权威版 SHA-256：`39412bcea3b082c9164f6429163ec9235f958445f3e64e6e658948196909756b`）与 [双哈希索引](hash-index.json)。
- **三梯队演进边界**：
  - **Wave 1（Mac + Desktop Web · 零阻塞 Mac 主线）**：Role `I` 拆分 `W1-I-Contracts`（纯契约）与 `W1-I-Tools`（生成器 + 三方向隔离 + 桌面边界守卫），前端随后落地 `tokens.css`、无宿主 `theme-resolver.ts` 与 `DetailSurface` 抽象；
  - **Wave 2（Windows 桌面 ∥ H5/PWA）**：前置 `0008` 6 端设备审计迁移与 `executor-ipc.ts v2`（`inherited_anonymous_pipe_pair`），交付 Win 9 项 OS 契约 + AppContainer 匿名管道沙盒 + H5 `<768px` 4 底栏壳 + 双通道鉴权 + `300ms/700ms` 活跃态 `<= 1s` 会话撤权；
  - **Wave 3（iOS + Android 原生壳）**：先经 `W3-I-SpikeAuth` 授权隔离样片实测锁载体，落地 `OpcOrbitAuthBridge`（含字节背压与写公钥/读密钥分离快记）、全参 `MobileDecisionConfirmation` 第 ⑥ 步同事务消费与推送 V2 直达 Sheet。
- **物理隔离红线**：浏览器 BFF（强制双 Cookie + CSRF）与独立受信原生网关（`/api/v1/native-plane1/*` 纯 Bearer 禁混 Cookie）彻底分流；废止违规 `426`，最低版本统一用 `403 CLIENT_BUILD_UPGRADE_REQUIRED`（维护态 `503`）。

## 2. Contracts & Edge Cases

- **Gate 1 / W1-I-Contracts 冻结契约**：`contracts/design-tokens.ts`、`contracts/platform-capability.ts`、`contracts/ui-copy-guard.ts`、`contracts/control-plane-epoch-check.ts`，零 DOM/宿主依赖，全过 `typecheck` 与 `typecheck:commercial`。
- **Gate 1 / W1-I-Tools 机械门禁**：`scripts/generate-design-tokens.mjs`（确定性生成 + `--check`）、`scripts/verify-commercial-isolation.mjs` & `packages/plane1-isolation-and-bots`（`R4-01` 三方向 + `packages/` 非 `plane1-*` 枚举 + 双向 symlink 逃逸检查）、`scripts/verify-desktop-boundary.mjs`（禁 `isMac`/`navigator.platform`/`__TAURI__`/`__TAURI_INTERNALS__`/反引 `apps/desktop/**` + 核验 `CLAUDE.md -> AGENTS.md` 软链）。

## Evals

> 以下全部端到端与真机验收项当前诚实标记为 `NOT RUN`（待对应 Wave 实施完成后按波次与选择分支逐项实跑并核签）。

| Eval ID | 波次 / 覆盖范围 | 阅卷官 | 环境 | 核心断言与期望退出码 | 实现方自测 | 独立方复验 |
| --- | --- | --- | --- | --- | --- | --- |
| XE01 | Wave 1 · G1 Token/WCAG/计算样式 | Code | Vitest + Playwright | 单源生成 CSS、WCAG AA、系统/显式深浅切换 `getComputedStyle`，`exit 0` | NOT RUN | NOT RUN |
| XE02 | Wave 1+ · G4 `R4-01` 与边界守卫 | Code | Repo CI | `verify:commercial-isolation` + `verify:desktop-boundary` + `check:engineering-os` + 负控夹具，`exit 0` | NOT RUN | NOT RUN |
| XE03 | Wave 1–2 · 双形态布局与 4 底栏 | Code + Human | Playwright 桌面+移动 | 逐元素可见/遮挡/折行、`1380×880`/`980×640`/`390×844`、4 底栏、坏样本 `1/2/6` 必拦，`exit 0` | NOT RUN | NOT RUN |
| XE04 | Wave 2–3 · G3 5 层权限与审批同源 | Code | 多端集成 | 六端轮写权限实时同步、缺依据硬锁、写/外发强审批、坏样本 `3/4/5` 必拦，`exit 0` | NOT RUN | NOT RUN |
| XE05 | Wave 1–3 · G4 平台能力诚实性 | Code | 多端集成 | 6 端 × 角色 × 可用态，非桌面本地 `.mcpb` 拖拽 DOM `= 0`、缺失默认关闭，`exit 0` | NOT RUN | NOT RUN |
| XE06 | Wave 2 · Windows F05 三基线与微卡片 | Code | `windows-latest` + Win 真机 | 三基线模板单测 + 按 `T2` 分流（脚本红队或结构化交互卡），`exit 0` | NOT RUN | NOT RUN |
| XE07 | Wave 2 · Windows 9 项 OS 与匿名管道沙盒 | Code | `windows-latest` + Win 真机 | `getrandom`/DPAPI/分 Job/ADS 归属/3 对匿名管道+独立代理桥+双任务单撤，`exit 0` | NOT RUN | NOT RUN |
| XE08 | Wave 2 · Windows 标准用户安装升级卸载 | Code + Human | 干净 Win10/11 x64 | Authenticode + RFC 3161 签名、非管理员安装/双拓扑/升级/卸载零残留，`exit 0` | NOT RUN | NOT RUN |
| XE09 | Wave 2 · H5 整页 SSR、CSRF 与 1s 租约 | Code | HTTPS 反代 + 真机浏览器 | 6 入口公共来源、预登录 CSRF、双事件流 `max <= 1000ms`、5 步唤醒与已开页草稿，`exit 0` | NOT RUN | NOT RUN |
| XE10 | Wave 3 · 移动窄桥背压与全参硬件确认 | Code + Human | iOS + Android 真机 | 原生登录 0 凭据、独立原生网关、字节背压、第 ⑥ 步全参硬件确认同事务消费，`exit 0` | NOT RUN | NOT RUN |
| XE11 | Wave 3 · 推送 V2 直达 Sheet 与分离快记 | Code + Human | iOS + Android 真机 | 隔离推送测试链、原生先覆幕布、冷热启直达 Sheet、写公钥/读密钥分离快记，`exit 0` | NOT RUN | NOT RUN |
| XE12 | Wave 1–3 · 60s 服务端停写与当波回退 | Code + Human | Real（按当波能力） | 先证授权可写→触发停写/强升 `403`/`503`→同主体 `<= 60s` 拒写、SW 精准清理，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-01 | 功能中心桌面 3 列轻卡片墙与极简去黑话 | Code + Human | Real（对照 `ref-01`） | 浅白左栏第 5 槽、单 `+ 添加系统`、3 列 6 卡无工程黑话/哈希，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-02 | 展开抽屉平滑收 2 列与 `980×640` 窄窗 | Code + Human | Real（对照 `ref-02/03`） | 宽/窄×开/闭 4 图零横向溢出、`Esc` 复原与焦点回归，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-03 | 未连一键连接置顶与 `+ 添加系统` 接入 | Code + Human | Real（对照 `ref-01`） | 连接即时置顶、双轨/自定义导入重启持久保留，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-04 | `允许 / 确认 / 禁用` 改权实时同步执行 | Code + Human | Real（对照 `ref-02/04`） | 「禁用」100% 硬拒、「确认」必弹审批抽屉、刷新不回滚，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-05 | 适用项目隔离与受限角色不可见 | Code + Human | Real（对照 `ref-02/04`） | 未授权项目 `/` 菜单 0 残留、非 `owner` 无管理入口，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-06 | 跨三系统交互微卡片与强制审批抽屉 | Code + Human | Real（对照 `ref-04`） | 可排序风险表、写/外发进审批抽屉列 3 系统依据、真实外发 `= 0`，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-07 | 搜索空态与单卡异常隔离降级 | Code + Human | Real（对照 `ref-03`） | 单卡红框「连接异常」与「重试」不拖死主窗、底栏演示提示清晰，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-08 | 手机 4 底栏 + 更多 2 列 + 悬浮搜索 | Code + Human | Real（对照 `ref-05a/05b`） | `390×844` 恰 4 底栏、2 列极简卡片、Bottom Sheet 热区 `>= 44pt` 无裁切，`exit 0` | NOT RUN | NOT RUN |
| FC-UX-09 | 一体机 3 分钟现场盲走与既有四区零回归 | Human | Real（全 6 图） | 产品负责人无提示盲走过关，切回既有四区无跳壳/无回归，`exit 0` | NOT RUN | NOT RUN |

## 4. Seven Principles Alignment

| 原则 | 具体做法与证据或 Eval ID |
| --- | --- |
| Poteto Pyramid | Layer 1 单源契约与双通道分流 + Layer 2 三方向 CI/桌面边界守卫/无循环双哈希校验 + Layer 3 按分支 `XE01–XE12` 与 `FC-UX-01~09`。 |
| Code is Memory | `XINV-01 ~ XINV-10` 与 6 坏样本均绑定可复跑自动化校验。 |
| Shift Left | Gate 1 先落地无依赖纯契约与机械工具，绝不拖慢 Mac 主线，防止 Wave 2/3 重写。 |
| Verification-first | `XE01–XE12` 与 `FC-UX-01~09` 全量预定义判据并诚实标 `NOT RUN`。 |
| Inner / Outer Loop | 保留 R1/R2 跨家族异构盲审裁决与 2 轮止损实情，后续由独立复验方核签实跑回执。 |
| Skill-based Orchestration | §5.2 逐路径对齐 `AGENTS.md` 角色权属与释放点，零跨写碰撞。 |
| Three Elemental Skills | 回链同目录 `intent.md` §5 并在 `plan.md` §2.2 呈现 5 项跨端 ADR 论证。 |
