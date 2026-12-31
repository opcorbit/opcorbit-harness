<!--
  In-repo sanitized mirror synced at Gate 1 (Role I).
  Local machine absolute paths have been replaced with logical references.
  External authoritative source: external-lock://architect/cross-platform-v0.1/plan.md
  External authoritative SHA-256: 39412bcea3b082c9164f6429163ec9235f958445f3e64e6e658948196909756b
  NOTE: Do NOT embed this mirror file self-SHA-256 here (avoids self-referential hash cycle);
  both external and in-repo hashes are indexed in work/cross-platform-v0.1/hash-index.json.
-->
# Architecture & Engineering Plan · OpcOrbit Harness 六端一致跨端架构与分梯队演进蓝图（`plan.md`）

- **文档角色**：`Plan` 阶段权威跨端工程蓝图（`plan.md` · 6 段落契约 · **`v1.2 · R2 停表后合同补齐定稿版`** · 基于 R2 终轮异构盲审 `plan-review-r2.md@096c399b` [`REVISE · 8 CLOSED / 12 PARTIAL / 0 OPEN · 残余 3 P0 (A–C) / 10 P1 (D–M) / 3 P2 (N–P)`] 严格遵守 **2 轮外循环复审硬上限**，未开 R3，已逐条补齐 `A–P` 全部 16 项工程合同与分工清单，待 Zane 拍板 4 项纯业务取舍后按 `6+2` 契约分梯队移交 `bot:Orca's CoS` 排重并路由 `bot:Engineer`）
- **日期**：2026-12-31（Asia/Shanghai）
- **作者**：`bot:Architect`（只读架构与工程 OS 把关官；零改动目标代码仓与上游文档）
- **关联工作项**：Architect [Item 143](item:143) ← Product [Item 142](item:142)（锁版宪法 `v0.2@052ac958`）｜ **零阻塞、全量可实施**叠加于在途 Mac 主线 Architect [Item 137](item:137) / CoS [Item 140](item:140) / Engineer [Item 141](item:141)（`plan.md v1.2@6fa4e0ce` & `PR #22@65d5bfd6`）与后端+UI 合流 CoS [Item 130](item:130)（`PR #20/#21/#23/#24`）
- **命中通道**：**通道 2 · `Spec & Evals-Driven`（1→10 硬化）**
- **风险档位**：**严格档（Strict）**
- **当前授权状态**：**未授权写码 / 未开 PR / 未向 CoS 派单**（Zane 已于 `2026-12-31 20:14 CST` 明确指示 **「我希望全部可以实施」**——锁定六端全量分梯队实施总目标；仅余 4 项纯业务口径拍板即可按阶段派单）

> **TL;DR（核心结论）**：**六端（`macOS / Windows / Desktop Web / H5(PWA) / iOS / Android`）完全可以全部实施落地，且 100% 不阻塞、不重开正在推进的 Mac Gate 0（`PR #22@65d5bfd6`）与 Gate 1（`PR #20/#21/#23/#24`）**。本 `v1.2` 严格诚实保留 R2 终轮裁决记录（不虚报 PASS、不越界开 R3），一次性补齐 R2 指出的全部 **3 项残余 `P0`（`A–C`）+ 10 项 `P1`（`D–M`）+ 3 项 `P2`（`N–P`）**：
> 1. **闭环 `P0-A`（原生纯 Bearer 与浏览器 BFF 强制 Cookie 彻底分流）**：保持 Mac `M1-Auth` 双 BFF 缺 Cookie 即 `401` 零松动，单立受信原生转发入口（`/api/v1/native-plane1/*` 纯 Bearer + 禁混 Cookie → 签发短时内部断言转本机 `Plane1RuntimeServer`）；以硬件设备公钥持有证明替代单纯 PKCE 签发原生令牌；显式纳入 `login/page.tsx`、`WorkbenchShell.tsx`、`BatchIssuesClientView.tsx` 预登录 CSRF 证明及旧 RN/桌面/2 套测试原子迁出写权。
> 2. **闭环 `P0-B`（会话终止 vs 分区失效分立、双代次解耦与数学闭合的 ≤ 1s 租约）**：彻底分离 `session.terminated`（严格匹配服务端授权五元组 + 单调 `seq`，绝不混入「或更高 epoch」）与 `scope.epoch_advanced`（仅冻结受影响范围并重验）；独立 `clientViewGeneration` 与 `serverSessionGeneration`，所有异步回调/草稿失效前先验代次；采用从**租约请求发起时刻单调时钟**计时的独立轻量续租（`300ms` 周期 / `700ms` 租约 + `250ms` 绘制 ≤ `950ms ≤ 1000ms`），迟到续租绝不复亮，离线/挂起单验首帧门禁。
> 3. **闭环 `P0-C`（移动硬件确认锁定规范动作与完整决定载荷）**：复用 Mac `plan.md v1.2` 全参 `canonicalAction + canonicalPayloadSha256`，挑战签发即固定项目、动作、选项/理由、设备密钥版本与服务端展示摘要；服务端按已验会话强制高危移动确认；`DecisionCommitOrchestrator` 先过鉴权与同载荷已成功幂等重放，未命中才在单事务第 ⑥ 步重算并逐字节比对载荷摘要、消费挑战并落账，严禁与 `p1tkt.v2` 互换。
> 4. **闭环 `P1 D–M` & `P2 N–P`**：补全母图全部释放边与 `W2-FC-BE`、`contracts/executor-ipc.ts` 显式版本化 `inherited_anonymous_pipe_pair`（单向双管道对 + 每运行独立 `egress-proxy`）、功能中心接入唯一 `wb30_plugin_registry` 第三轨 `custom_connector` 与 5 层交集、6 端设备审计兼容迁移前置至 Wave 2 首登前、逐路径对齐 `AGENTS.md` 角色权属（含 `CLAUDE.md` 软链核验与无宿主依赖 `src/ui/theme/theme-resolver.ts`）、以 `403 CLIENT_BUILD_UPGRADE_REQUIRED` 替代违规 `426`、补齐按业务选项分流的 `XE01–XE12` 及全部实码快照坐标与 Build 交接明细。

### 证据分级声明（实测 / 推断 / 未知 · 诚实审计口径）
- **实测（只读调查 `ctx_432c16979d47` [`7a891128`] + Codex `gpt-6.3-astra ultra` R1 [`61b0d075`] & R2 [`096c399b`] 核验；全部构建、CI、沙盒、真机与 Zane 验收均为 `NOT RUN`）**：
  - 上游锁版 13 产物 + `ui-ux-acceptance-v0.2` 全部 6 张基准图（`4248d2bd / b3834f79 / 8562cde7 / c10472f4 / 70a88d7d / 79787af3`）逐字节核验吻合；
  - 实时仓库快照（`2026-12-31 20:14 CST`）：`origin/main @ 28809375`、`PR #20 @ aa3424bb`（48 文件）、`PR #21 @ aa7aa556`（37 文件，含 33 表 `W/migrations.sql`）、`PR #22 @ 65d5bfd6`（18 文件，Mac Gate 0 `D0`，CSP `0806a4d9` / JSON `14f1f0df`）、`PR #23 @ fc78e171`（`wb30` opt-in UI）、`PR #24 @ cf0be1a6`（29 样本验收夹具与 `work/wb1230-workbench` 索引）；
  - R2 实核事实：`#20/#21/#23` 含 `W/core/` 8 文件 + 目录外 `packages/plane1-cockpit-runtime/tests/wb30/core/core.test.ts`；三处 CSP 候选（仅替 `frame-src` 无换行）：Mac `450833e9` / Win HTTP `dd85724a` / Win HTTPS `befa1c00`；`contracts/http-sse.ts` 当前拒 `400/423/426`、支持 `403`；`src/worker/sandbox-profiles.ts:616-631` 为非 Mac 官方 CLI 拒绝分支；本文件零本机绝对路径、零凭据前缀。
  - **审后修改诚实声明**：本 `v1.2` 为 R2 2/2 停表后按 R2 报告逐项补齐的工程定稿，**未经 R3 复审**；所有代码实施与 `XE01–XE12` 均须在 `Build` 阶段经实跑验证并由独立复验核签。
- **推断与估算**：三类移动端载体代码复用分母（`wb30` 102 生产文件 / 32,773 LOC）与跨端传输耗时预算分解（待样片与真机实测校正）。
- **未知（归样片与真机门禁）**：三载体同切片真机实测数据、Win10/11 客户端真机 WebView2 进程隔离与真实睡眠实测、Windows AppContainer 匿名管道吞吐与 AV 误报率、Android StrongBox 机型覆盖率与国内厂商推送周期。

---

## §1 精确仓基线、上游版本锁与 R2 `A–P` 全量闭环总账

### 1.1 实时代码仓基线快照（`2026-12-31 20:14 CST` 实测）

| 锚点 | 坐标 / 精确 Commit SHA | 实测状态与对本蓝图的约束 |
|---|---|---|
| **权威代码仓** | `zanehu-ai/opcorbit-harness`（本地 `refs/heads/main @ 5b49ac6` 滞后，开工须快进至最新 `origin/main`） | `origin/main @ 28809375a59558fd80964a45fa3000840d137868`（含 PR #18/#19） |
| **在途 `PR #20`（Item 130）** | `28809375 → aa3424bba73059c5d09ece14eea8555ee58415fd`（48 文件） | `OPEN`；`wb30` core（含 `system-clock.ts`）+ Wave A runtime |
| **在途 `PR #21`（Item 130）** | `aa3424bb → aa7aa556e318bb52535b7e5cb17361567d4d665f`（37 文件） | `OPEN`；Wave B persistence + 33 表 `W/migrations.sql` |
| **在途 `PR #23`（Item 130）** | `feat/wb30-pr2-optin-workbench-ui @ fc78e1712c500feb823f4e7e02bd0a0fe2ed1e81` | `OPEN`；含 `UnifiedWorkbench.tsx` 与 `features/*/wb30/**` 新版前端 UI（与 `wb30-be-c3 @ b5a02fed` 在 `app/cockpit/`、`features/` 及适配器上 diff 为空） |
| **在途 `PR #24`（Item 130）** | `feat/wb30-pr3-acceptance-fixtures-and-work-index @ cf0be1a6d94751604f30e1e66172b580034c0d3e` | `OPEN`；29 样本验收夹具与 `work/wb1230-workbench` 索引（**注意：7 树均未见 `db/migrations/0006*`，Gate 1 仍须由 Role `I` 落盘 `0006_wb30_base.sql` 并重锁 `W/core/` 8 文件 + 目录外 `tests/wb30/core/core.test.ts` 完整 9 文件精确指纹**） |
| **在途 `PR #22`（Mac Gate 0 `D0`）** | `28809375 → 65d5bfd634a16d9573dac01ac2139a6ca8c5126c`（18 文件） | `OPEN`；相对初版 `ce6a2eea` 更新了 14 个文件（登录/撤权/取消/桥/测试）；CSP 字符串 `0806a4d9` / JSON `14f1f0df`；**本蓝图不要求重开或修改 `#22`** |
| **Mac 主线母蓝图** | `opcorbit-mac-v0.1/plan.md`（`v1.2@6fa4e0ce`） | 已获 Zane 全项拍板；本蓝图作为其跨端增量，零省略原 Gate 0/1 任何前置 |

### 1.2 上游产品版本锁与 6 张核心验收基准图（逐字节核验一致）
- **设计宪法 `v0.2`**：`product:cross-platform-v0.1/six-platform-design-constitution-v0.2.md`（`sha8: 052ac958` · Zane `19:08–19:10 CST` 批复锁版）
- **实码 UI 审计**：`product:cross-platform-v0.1/real-code-ui/real-code-ui-audit.md`（`sha8: 36a27912` · `3039`/`3000` 实机数据来源）
- **UI 验收单 `v0.2`**：`product:appliance-demo-plugins/ui-ux-acceptance-v0.2.md`（`sha8: 22bdd43c` · `FC-UX-01~09` + 6 坏样本 · 全项 `NOT RUN`）
- **交互原型 `v0.3`**：`product:appliance-demo-plugins/feature-center-plan-b-v0.3.html`（`sha8: 3db0afba` · 只读参考）
- **U 6 张基准图（2× · 独立复算 6/6 一致）**：`ref-01`（`1380×880` · `4248d2bd`）、`ref-02`（`1380×880` · `b3834f79`）、`ref-03`（`980×640` · `8562cde7`）、`ref-04`（`1380×880` · `c10472f4`）、`ref-05a`（`390×844` · `70a88d7d`）、`ref-05b`（`390×844` · `79787af3`）；另全景/实机图 `final-01`（`fdb2ab0c`）、`01-live-3039`（`566a587a`）、`02-live-3039-mobile`（`f8794677`）、`03-vs-wb30`（`d39bed26`）4/4 一致。
- **本轮实证与两轮盲审**：`repo-empirical-audit.md`（`7a891128`）、`plan-review-r1.md`（`61b0d075` · `REVISE 8/10/2`）、`plan-review-r2.md`（`096c399b` · `REVISE 3/10/3`）。

### 1.3 R2 终轮全部 16 项残余发现（`A–P`）逐条闭环总账

| R2 编号 | 级别 | 根因摘要 | 本 `v1.2` 权威闭环落点 |
|---|---|---|---|
| **A** | `P0` | 原生纯 Bearer 与 Mac 双 BFF 缺 Cookie 即 `401` 冲突；缺设备密钥证明、旧端/测试迁移与现有请求 CSRF 写权 | §3.4.2 独立受信原生网关 `/api/v1/native-plane1/*`（纯 Bearer 禁混 Cookie → 签发短时内部断言转本机 `server.ts`）+ 硬件私钥持有证明 + `login/WorkbenchShell/BatchIssuesClientView` CSRF 写权 + 2 套测试原子迁出 |
| **B** | `P0` | `sessionId` 匹配与「或更高 epoch」混用、本地改服务端代次、旧流未退场、续租时基可能超 1 秒 | §3.4.3 分立 `session.terminated`（严格五元组+`seq`）与 `scope.epoch_advanced`（仅冻结受影响范围重验）；拆离 `clientViewGeneration` 先验拦截一切回调/草稿失效；独立 `300ms` 轻量续租（起算于 `t_req_start` 单调时钟，`700ms + 250ms <= 950ms`） |
| **C** | `P0` | 移动硬件确认 11 要素未锁定规范动作、选项与理由摘要，未定服务端必验规则 | §3.2.2 绑定 Mac 规范 `canonicalAction + canonicalPayloadSha256 + deviceKeyVersion + serverDisplaySummarySha256`；服务端按已验会话强判必需；先过鉴权与同载荷成功重放，未命中才在单事务第 ⑥ 步重算比对并原子消费 |
| **D** | `P1` | 母图漏 M4 前端释放、`W2-FC-BE`、`W1-I` 拆纯契约与工具升级、Sandbox→Core→联合验收顺序 | §5.1 修正完整母图差量 DAG（`W1-I-Contracts` 与 `W1-I-Tools` 分离，Mac 绝不等扩展；补 `M4` 前端释放、`M3-Broker → W2-FC-BE → UI`、`W2-Win-Sandbox → W2-Win-Core → Win 联合退出门`） |
| **E** | `P1` | 原生三元组端点签发/旧 `D0` 锁认领、`reverse-proxy.ts` 与 `auth-context.ts` 本人只读重验规则 | §3.4.4 沿用 Mac 签名 `epoch-check` 合同；稳定存储身份与签发端点集分离（无轮换证明的旧 `D0` 锁维持待核）；单列本人只读重验代理与鉴权规则（区别于管理撤权角色） |
| **F** | `P1` | `contracts/executor-ipc.ts` win32 Zod 仅认 `inherited_anonymous_socketpair`；匿名管道单向与每运行独立 `egress-proxy` 隔离；`AGENTS.md:13` 启动器归属 | §3.3.2 Role `I` 显式版本化 `contracts/executor-ipc.ts` 新增 `inherited_anonymous_pipe_pair`；明确三对单向管道 `(control/data/proxy rx+tx)` + 每运行独立 `egress-proxy` 实例（撤 A 不伤 B）+ Role `I` 明确启动器归属与双任务单撤测试 |
| **G** | `P1` | 功能中心 vs `W/access` Bot 权限与 `permissionRevision`、唯一 `wb30_plugin_registry` 第三轨 `custom_connector` | §3.5.3 统一服务端 `workspaceOwner` 来源、5 层交集顺序、扩展唯一 `wb30_plugin_registry` 新增 `'custom_connector'` 轨（禁平行建表）并统一 `permissionRevision` 版本比对 |
| **H** | `P1` | `T1` 选型与 `W3-Spike` 授权互为前置、正文预置 Capacitor 路径与新壳隔离前置 | §2.2 & §5.1 & §6.1 解耦：本轮仅批样片资源与硬门槛（正文去预设路径），Role `I` 在样片前先授权隔离目录、独立构建与隔离负控，旧 `apps/mobile` 保持可回退，样片数据齐备后再由 Zane 锁载体 |
| **I** | `P1` | 断网封钥后如何离线新建草稿、H5 已开页 vs 冷启边界、独立上传 API | §3.4.5 分离非对称/只写封存公钥（断网可新建加密草稿）与读解密钥（锁屏封存、重验后解锁）；明确 H5 仅承诺已打开页离线草稿（禁缓存敏感 HTML 冷启）；单列非敏感独立快记入口与 `POST /api/plane1/wb30/personal-inbox-drafts` 路由 |
| **J** | `P1` | Wave 2 已需 6 端审计但 `0008` 排在 Wave 3，`0000/0001` 4 旧值 `NOT NULL CHECK` 与 5 处设备信任文件 | §3.2.3 将 `db/migrations/0008_cross_platform_device_and_mobile.sql`（严格追加 `client_platform_kind` 列 + 兼容保留旧 `device_type` 4 值映射，零改旧迁移）前置至 **Wave 2 首个新端登录前**，同步覆盖 5 处设备信任/存储文件 |
| **K** | `P1` | `§5.2` 越过 `AGENTS.md` 独占前缀、`Cargo.lock`/`sqlite-schema.sql` 归属、`CLAUDE.md` 软链与无宿主 `theme-resolver.ts` | §5.2 逐路径归位原 `AGENTS.md` 角色（`I/A/P/P-ctrl/U/X1..X8/B3/S/Broker/V/W2-M1/W2-M2`）并标移交点；`CLAUDE.md` 仅验软链 `→ AGENTS.md`；`X1` 抽离无宿主 `src/ui/theme/theme-resolver.ts`（禁反引 `apps/desktop/src/lib/themeMode.ts`） |
| **L** | `P1` | `XE01–XE12` 节点名对齐、计算样式/桌面项目遗漏与按 `T2`/`T4` 选择分流验收 | §4.2 全部对齐母图真实切片名，补齐浏览器 `computedStyle` + 桌面 Playwright 项目，按 `T2-A/B` 与 `T4-A/B/C` 明确分流必跑/延期用例，每波 `XE12` 只验当波已交付能力 |
| **M** | `P1` | `426` 违背 RFC 9110/9113 HTTP/2、`contracts/http-sse.ts` 拒 `423/426`、60s 演练未先证授权写 | §6.2 废止 `426`，改用既有标准 **`403` + `CLIENT_BUILD_UPGRADE_REQUIRED`**（维护态沿用 `503`），保持 `http-sse.ts` 契约洁净；每次 60s 演练必先证有效身份可写再触发停写并核同主体拒写，样式回退与紧急停写分演练 |
| **N–P** | `P2` | 实时 PR `#20–#24` 坐标与行号更新、原生桥字节背压/Keystore 密钥与密文区分、`spec.md` `## Evals` 与无循环双哈希索引 | §1.1 同步最新 `#20–#24` 与 `sandbox-profiles.ts:616-631`、三 CSP 哈希；§3.2.1 补单帧/总积压字节上限、拉取/确认、不可复用 `streamId`、Keystore 密钥与密文分离及推送隔离测试账；§6.3 补 `## Evals` 强制节与外部独立双哈希索引 |

---

## §2 系统架构、聚焦 `Before → After` 架构图与 5 项跨端 ADR 裁决

### 2.1 聚焦改动面的 `Before → After` 跨端架构对比

```mermaid
flowchart LR
  subgraph BEFORE["Before（origin/main@28809375 + PR #20/#21/#22@65d5bfd6/#23/#24）"]
    direction TB
    B_TOK["样式与主题割裂<br/>10+ 样式文件 / 局部常量盖过 :root<br/>workbench & home 缺深色 / dark=false<br/>localStorage 存日程/收藏未分区"]
    B_DESK["Desktop (PR #22 D0 · 零重开)<br/>仅 macOS / CSP 0806a4d9 (frame/child none)<br/>/dev/urandom 返错 / InMemoryKeychain<br/>Win 沙盒同步 PowerShell + 空 controlFrames"]
    B_EDGE["Web / H5 入口与事件流<br/>2 处 SSR 页独立 notFound() + 2 路 BFF 锁本机<br/>session 回包露 token / 缺预登录 CSRF<br/>按 actor 撤单会话 + 旧帧先清空缓存"]
    B_MOB["旧 apps/mobile (Expo RN)<br/>旧 3-Tab 遥控 / JS 堆持 Bearer<br/>0 Keychain / 0 硬件签章 / 0 Android 脚本<br/>32.8k wb30 DOM 0% 原生视图复用"]
  end

  subgraph AFTER["After（承接 Mac 母图 · 六端全量可实施安全架构）"]
    direction TB
    A_SHARED["跨端单源真源（Role I / X1 · 0 违背 R4-01）<br/>• contracts/{design-tokens,platform-capability,ui-copy-guard,mobile-native-bridge,executor-ipc v2}.ts<br/>• 确定性生成 src/ui/theme/tokens.css + 无宿主 src/ui/theme/theme-resolver.ts<br/>• features/*/wb30/** (共享 UI Core + DetailSurface 抽屉/Sheet)"]

    subgraph W12["Wave 1 (护栏零阻 Mac) & Wave 2 (Windows ∥ H5/PWA)"]
      A_TAURI["Tauri 2 桌面双端 (三基线 CSP 模板)<br/>• D0(0806a4d9) -> Mac M3(450833e9) -> Win(HTTP dd85724a / HTTPS befa1c00 / 无脚本)<br/>• 9 项 OS 契约: getrandom / SecItem&DPAPI / CFAlert&TaskDialog / 分 Job / 无锁冲突 ReplaceFileW<br/>• Win 正式沙盒: Rust windows-sys AppContainer + 3对单向匿名管道 + 每运行独立代理桥"]
      A_H5["Desktop Web & 移动 H5/PWA (<768px 4底栏)<br/>• 4底栏 + 悬浮搜索(含语音态) + 2列「更多」/「功能中心」+ BottomSheet<br/>• 仅静壳版本化 SW (unregister + caches.delete) / 公共来源判定覆2页SSR+2路BFF<br/>• 5步唤醒重验 + 300ms/700ms 单调续租 + 已开页四列快记"]
    end

    subgraph W3["Wave 3 (iOS + Android · 经单切片样片实测后由 T1 锁定载体)"]
      A_MOB["原生移动壳 (Role I 授权隔离目录 · 独立 lockfile/CI)<br/>• 原生登录 + 硬件设备公钥签发 + 禁共享 Cookie + OpcOrbitAuthBridge(POST流+blob+字节背压)<br/>• 独立 MobileDecisionConfirmation(绑全参载荷摘要 + 第⑥步同事务消费，禁混 p1tkt.v2)<br/>• 原生先覆幕布 + 推送 V2 直达 Sheet + 写公钥/读密钥分离快记"]
    end

    A_EDGE["统一双通道入口与权威边界<br/>• 浏览器 BFF: 强制 HttpOnly 双 Cookie + CSRF + Fetch Metadata (零放宽 Mac M1-Auth)<br/>• 受信原生网关 (/api/v1/native-plane1/*): 纯 Bearer 禁混 Cookie -> 短时内部断言转本机运行时<br/>• 分立 session.terminated(五元组+seq) 与 scope.epoch_advanced + 统一功能中心 5层权限交集"]

    A_SHARED --> A_TAURI
    A_SHARED --> A_H5
    A_SHARED --> A_MOB
    A_TAURI <-->|"零凭据 Tauri IPC"| A_EDGE
    A_H5 <-->|"同源 HTTPS 双 Cookie + 会话流"| A_EDGE
    A_MOB <-->|"原生窄桥纯 Bearer + 独立原生网关"| A_EDGE
  end

  BEFORE -. "Mac 母图 Gate0/1 -> Wave 1 护栏 -> Wave 2 Win ∥ H5 -> Wave 3 样片定版落地" .-> AFTER
```

### 2.2 五项跨端 ADR 权威裁决（Three Elemental Skills · 完全去预设、可分步验证）

| ADR | 裁决方案与验证边界 | Design Principles（不变量与门禁层） | Project Goals | Empirical Research & 诚实边界 |
|---|---|---|---|---|
| **XADR-1**<br>Wave 3 移动载体样片门禁、二进制/流式窄桥与全参硬件确认事务（闭 `A/C/H/J/O`） | ① **载体选型与样片授权分离**：本轮仅锁定**同切片横向样片实测门槛**（同一业务切片、同一对 iOS+Android 真机对比 **Capacitor 独立壳**、**独立 Tauri 2 Mobile 工程** 与 **既有 Expo 壳隔离副本嵌共享 Web 核心**；纯 RN 重写 32.8k LOC 触发双 UI 冲突不在选项内）；Role `I` 先授权隔离样片目录与隔离负控，实测数据齐备后再由 Zane 锁定最终载体；② **统一窄桥 `OpcOrbitAuthBridge`**：原生登录页、硬件设备公钥注册与持有证明签发、独立原生转发网关 `/api/v1/native-plane1/*`（纯 Bearer 禁混 Cookie）、二进制安全 `utf8/base64`、`GET/POST` 有序分片流（单帧与总积压字节上限、拉取确认、不可复用 `streamId`、终态唯一、断流不重放写、锁屏中止）；③ **独立 `MobileDecisionConfirmation` 事务**：绑定 Mac 规范 `canonicalAction + canonicalPayloadSha256 + deviceKeyVersion + serverDisplaySummarySha256`，先过鉴权与同载荷成功重放，未命中才在 `DecisionCommitOrchestrator` 第 ⑥ 步单事务重算比对并原子消费（禁与 `p1tkt.v2` 互换）；④ **6 端设备迁移前置至 Wave 2 首登前**（`0008` 追加 `client_platform_kind` 并保旧 4 值 `CHECK` 兼容）。 | WebView JS 明文凭据 `= 0`（Layer 1）；纯 Bearer 与 Cookie 路由物理分流（Layer 1/2）；硬件确认全参摘要与第 ⑥ 步写入逐字节一致（Layer 1/3）；硬件密钥与令牌密文物理分离（Layer 1）；推送真机隔离测试账与预览零真实外发分账（Layer 3）。 | 六端统一核心、iOS/Android 推送冷启 `≤ 2` 步直达审批 Sheet、硬件确认零掉包零多执（G2/G3，AC3–AC7）。 | 实证：`apps/mobile` 39 路径（旧 3-Tab、JS 持 Bearer、缺 Android 脚本）；`wb30` 102 生产文件 / 32,773 LOC（复用率仅作未测估算分母，待样片实测）；`0000/0001` 4 旧设备值 `NOT NULL CHECK` 涉及 5 处设备信任文件；`Capacitor` 事件入参为 `{ isActive }`。 |
| **XADR-2**<br>Wave 2 Windows 桌面端、三基线 F05 CSP 与正式 `executor-ipc.ts` 沙盒（闭 `F/L/N`） | ① **三基线 F05 模板治理**：D0 `#22`（`0806a4d9`）/ Mac M3（`450833e9`）/ Wave 2 Windows（经 `T2` 锁定：脚本卡选单一 scheme HTTP `dd85724a` 或 HTTPS `befa1c00` 并同步收口 `security.rs`/`plane1_runtime.rs`/`tauriBridge.ts` 3 处 Origin 表，或首发无脚本结构化交互卡 `0806a4d9`），`child-src 'none'` 零放宽；微卡片首选单文档清单，分资产须拆导航授权与限期清单授权；② **9 项可安装/可恢复 Win32 OS 契约**：`getrandom`（含 `Cargo.lock`）、`Comctl32 v6 TaskDialogIndirect`、DPAPI+CredMan（限 `CredentialBlob`、禁回退内存）、逐级句柄防保留名与长路径、分 `JobObject`、无锁冲突 `CreateFileW→close→MoveFileExW/ReplaceFileW`+ADS、`WM_POWERBROADCAST` 含锁屏与真实睡眠、WebView2 双窗校验、分平台构建/签名与标准用户安装升级卸载；③ **正式 Windows 沙盒**：Role `I` 显式版本化 `contracts/executor-ipc.ts` 新增 `inherited_anonymous_pipe_pair`，原生 Rust `windows-sys` 启动器（由 Role `I` 授权独立产物归属）建立 3 对单向匿名管道 `(control/data/proxy rx+tx)` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` + 每运行独立 `egress-proxy` 复用桥（撤 A 不伤 B），BYOS（`sandbox-profiles.ts:616-631`）维持 `fail-closed`。 | 3 处 Origin 表与三基线模板单测（Layer 2）；版本化 `executor-ipc.ts` Zod 合同测试（Layer 1/2）；单次运行独立代理与双任务单撤测试（Layer 3）；`windows-latest` Server CI 与 Win10/11 客户端真机证据分层（Layer 2/3）。 | Windows 实现与 Mac 对等的双拓扑、原生弹窗、插件沙盒、撤权与交互验收，零阻塞 Mac D0/M1–M4（G1/G3/G4）。 | 实证：`wry 0.58.2` & `tauri-utils 2.11.1` 源码证实 `useHttpsScheme` 映射；`contracts/executor-ipc.ts` win32 仅认 `inherited_anonymous_socketpair` 故必先版本化；`egress-proxy.ts:838-855` 销毁单实例全部隧道故必按运行独立实例化；`sandbox-profiles.ts:616-631` 为非 Mac BYOS 拒绝分支。 |
| **XADR-3**<br>Wave 2/3 H5 整页接入、双通道鉴权、数学闭合 1s 撤权与分离密钥快记（闭 `A/B/E/I/M`） | ① **公共来源判定覆 6 处入口**：统一覆盖 `app/cockpit/page.plane1.tsx`、`batch-issues/page.plane1.tsx`、`CockpitClientHost.tsx`、两路 BFF、登录 `?next=` 与反代（保服务间 loopback 与非 commercial）；② **双通道鉴权彻底解耦**：浏览器走 Cookie BFF（默认响应白名单零 Bearer、预登录 CSRF 证明覆 `login`/`WorkbenchShell`/`BatchIssuesClientView`、Fetch Metadata、`GET/HEAD` 零写副作用）；原生走独立 `/api/v1/native-plane1/*` 纯 Bearer 入口（禁混 Cookie、不强求浏览器 `Origin`）；③ **分立撤权流与数学闭合 ≤ 1s 租约**：分立 `session.terminated`（严格五元组+`seq`）与 `scope.epoch_advanced`（局部冻结重验）；`clientViewGeneration` 独立于服务端代次；专用轻量 `300ms` 续租（起算于 `t_req_start` 单调时钟，`700ms` 租约 + `250ms` 绘制 ≤ `950ms`），迟到不复亮，旧流消费者明确迁出；④ **统一 5 步唤醒重验 + 本人只读重验代理**：H5 单站优先（异站重登），原生稳定身份与签发端点集分离（无轮换证明旧 `D0` 锁维持待核）；`reverse-proxy.ts` 与 `auth-context.ts` 单列本人只读 `epoch-check` 规则；⑤ **写公钥/读密钥分离快记**：H5 仅承诺已开页离线草稿，原生走非敏感独立快记窗；断网封存读解密钥，用只写封存公钥加密新建草稿；独立上传路由 `POST /api/plane1/wb30/personal-inbox-drafts` + 清理既有 `localStorage` 业务泄漏；⑥ 废止违规 `426`，最低版本统一用标准 `403 CLIENT_BUILD_UPGRADE_REQUIRED`（维护态 `503`）。 | Cookie 与纯 Bearer 物理分路由（Layer 1）；`session.terminated` 与 `scope.epoch_advanced` 强类型分离 + `clientViewGeneration` 先验拦截（Layer 1/3）；单调时钟租约计算与迟到拒复亮（Layer 1/3）；写/读密钥分离与四列主键（Layer 1）；SW 仅清目标 scope 与版本缓存（Layer 2）。 | 公网/LAN 冷开整页 200 且壳身份正确；活跃态撤权清屏 `max ≤ 1000ms` 且 0 误清他会话/草稿；快记不重不丢且边界诚实（G2/G3/G4）。 | 实证：R1/R2 实测复现旧流 `seq=1` 误清与 `recordSessionEpochOnly` 缺目标重读；`login/WorkbenchShell/BatchIssuesClientView` 现均无 CSRF 头；`contracts/http-sse.ts` 拒 `423/426`、支持 `403`；RFC 9110 §7.8 & RFC 9113 §8.2.2 禁 HTTP/2 下滥用 `426`。 |
| **XADR-4**<br>单源 Token 无宿主解析、唯一功能中心权限注册表与 `R4-01` 门禁（闭 `G/H/K`） | ① **单源 Token 与无宿主主题解析**：`contracts/design-tokens.ts` 确定性生成 `src/ui/theme/tokens.css`；`X1` 抽离**无宿主依赖的 `src/ui/theme/theme-resolver.ts`**（Web 与 Desktop 各自注入环境，**严禁共享前端反向导入 `apps/desktop/src/lib/themeMode.ts`** 守方向 3）；移除各 CSS Module 局部颜色常量；`W2-M1` 同步改 `apps/desktop/src/main.tsx`、`themeMode.ts` 与旧 WCAG 测试（确保读生成物而非空转发文件）；② **功能中心统一并入 Mac 唯一注册表**：不平行建第二套注册表；在 Mac 唯一 `wb30_plugin_registry` 扩展第 3 轨 `'custom_connector'`，明确服务端 `workspaceOwner` 来源与 5 层权限交集（`owner系统启停 ∩ 适用项目 ∩ Bot W/access[deny优先] ∩ 工具策略 ∩ 写/外发恒强审批`），统一对齐 `W/access` 的 `permissionRevision` 版本比对；③ **`R4-01` 完整负控**：严守 `AGENTS.md:9` 禁非 `plane1-*` `packages/`；Role `I` 在样片/新壳前授权隔离目录、更新 `commercial-nft-adapter.mjs` / `tsconfig.commercial.json` 及商业产物排除 `manifest/public/sw` 检查；④ 跨版本差异表提交 Product + Mac + Zane 共签 `T3`（批准前不放宽容差）。 | 无宿主 `theme-resolver.ts` 守方向 3（Layer 2）；单一 `wb30_plugin_registry` + `permissionRevision` 防平行真源（Layer 1/3）；`commercial-nft-adapter` 双向链接与商业产物终检（Layer 2）；浏览器 `computedStyle` + WCAG 实测（Layer 3）。 | 六端视觉同源无局部串色；功能中心权限 5 层交集实时一致且执行点强拦截；商业隔离零违规（G1/G3/G4）。 | 实证：`apps/desktop/src/lib/themeMode.ts:55-69` 跟系统时移除 `data-theme`，共享前端导入会触发方向 3 违规；`W/access/service.ts:834-845` 使用字符串 `permissionRevision`；`commercial-nft-adapter.mjs` 仅排除旧 `apps/mobile`。 |
| **XADR-5**<br>Wave 1 零阻塞护栏母图挂接与按分支执行的 `FC-UX-01~09`（闭 `D/K/L/P`） | ① **拆分 Role `I` 早期纯契约与后续门禁工具**：`W1-I-Contracts` 在 Gate 1 出口仅冻结无依赖纯类型，让 `M1-Auth ∥ M1-Prep-Front` 并行且 **Mac 路径永不等跨端扩展**；② **补齐全部释放边与精确角色权属**：`M4` 前端释放 → `W2-H5-MobileUI`，`M3-Broker → W2-FC-BE → UI`，`W2-Win-Sandbox → W2-Win-Core → Win 联合退出门`；所有路径按 `AGENTS.md` 原角色（`I/A/P/P-ctrl/U/X1..X8/B3/S/Broker/V/W2-M1/W2-M2`）逐一归位，`CLAUDE.md` 仅验软链 `→ AGENTS.md`；③ **按业务选项分流 `XE01–XE12`**：与真实切片名一致，显式区分桌面/移动 Playwright 项目、浏览器计算样式、`T2-A/B` 与 `T4-A/B/C` 验收分支，每波 `XE12` 仅演练当波能力；④ 完整落地 `FC-UX-01~09`（6 图含 `ref-03` + 6 坏样本 + 逐元素防裁切）与无循环双哈希仓内同步索引。 | 纯契约零阻塞隔离（Layer 1）；`AGENTS.md` 独占前缀机械检查（Layer 2）；按分支执行的 `XE` 拒未知 suite 与 0 用例（Layer 2/3）；逐元素可见/遮挡/折行断言破 `overflow: hidden` 盲区（Layer 3）。 | 六端全量可实施，Mac 主线零延期，每波交付物、责任人与验收分支 100% 明确无死锁（G1–G4，AC1–AC8）。 | 实证：R2 图可达性验证发现 `v1.1` 漏 `M4` 前端释放与 `W2-FC-BE`、`W1-Guard-*` 无同名节点、`spec.md` 须含 `## Evals` 标题、文件内自写自身哈希会改变字节；均已于本 `v1.2` 彻底闭环。 |

---

## §3 模块边界、接口/状态契约与倒金字塔门禁落点

### 3.1 倒金字塔（Poteto Pyramid）四层跨端门禁分布
- **Layer 1（数据结构、状态归属与类型边界）**：① `contracts/design-tokens.ts`（唯一 Token 真源）、`contracts/platform-capability.ts`（纯类型/函数，版本化能力+可用态，缺失默认关闭）、`contracts/mobile-native-bridge.ts`（原生登录 + 二进制/POST 流 + 字节背压 + 全参 `MobileDecisionConfirmation`）、`contracts/executor-ipc.ts v2`（`inherited_anonymous_pipe_pair`）、`contracts/http-sse.ts`（分立 `session.terminated` 与 `scope.epoch_advanced`、标准 `403 CLIENT_BUILD_UPGRADE_REQUIRED`）；② 浏览器 Cookie BFF 与原生纯 Bearer 网关物理分路由；③ 单一 `wb30_plugin_registry`（新增 `'custom_connector'`）+ 统一 `permissionRevision`；④ 写封存公钥与读解密钥分离的离线四列快记（`OfflineQueueableAction = PersonalInboxDraftOnly`）；⑤ `0008` 追加 `client_platform_kind` 6 端审计列并兼容旧 4 值 `CHECK`。
- **Layer 2（编译、静态检查与自定义 Lint/CI）**：① TS→CSS 确定性生成与无宿主 `src/ui/theme/theme-resolver.ts` 守方向 3；② `verify:commercial-isolation` 增目录枚举、跨边导入、NFT 双向符号链接、样片/新壳隔离与商业构建终检（核 `manifest/public/sw`）；③ `verify:desktop-boundary` 禁 `app/cockpit/**` & `features/**` 出现 `isMac`/`navigator.platform`/`__TAURI__` 与无保护 `/dev/urandom`/`Some(62)`；④ D0/M3/Win 三基线模板与 3 处 Origin 表单测；⑤ `CLAUDE.md → AGENTS.md` 软链核验 + 零本机路径 + `spec.md` `## Evals` 检查；⑥ 路径过滤 `macos-14` + `windows-latest` CI（与客户端真机证据分列）。
- **Layer 3（运行时单事务/沙盒/逐元素 Evals）**：① 6 处入口统一公共来源判定 + 预登录/写操作 CSRF 证明；② `DecisionCommitOrchestrator` 第 ⑥ 步重算全参载荷摘要同事务消费移动硬件挑战；③ `300ms/700ms` 单调时钟可见租约 + 统一 5 步唤醒重验；④ Rust `windows-sys` 3 对单向匿名管道 + 每运行独立 `egress-proxy` 复用桥 + 双任务单撤验证；⑤ 逐元素可见/遮挡/折行断言 + 6 坏样本独立拦截；⑥ 先证授权可写再停写的 60s 演练。
- **Layer 4（最小文档与人工高危复核）**：本 `plan.md v1.2`、独立双哈希同步索引、Product + Mac + Zane 共签视觉差异表与 Zane 3 分钟盲走签认（`FC-UX-09`）。

### 3.2 `XADR-1` 权威契约：原生窄桥（含字节背压）、全参硬件确认事务与前置 6 端设备迁移（闭 `A/C/J/O`）

#### 3.2.1 窄化二进制/流式原生桥（`contracts/mobile-native-bridge.ts`，Role `I` 独占，闭 `O`）
- **原生登录与设备公钥证明**：原生登录页完成认证 + 设备首次登记生成硬件私钥（iOS Secure Enclave / Android Keystore，**明确区分硬件密钥与由其加密保护的令牌密文，严禁把用户口令当持久凭据**）；后续原生会话签发/续期（`POST /api/v1/session/native`）必带该已登记设备密钥的持有签名证明（不靠单独 RFC 7636 PKCE 冒充设备证明）；WebView JS 零见凭据，独立原生入口剔除 Web 手动令牌提示，禁共享 Cookie、禁远程导航、禁第三方脚本与子帧调桥。
- **流式与背压硬约束**（在 `v1.1` `NativeFetchRequest` / `NativeStreamOpenRequest` 基础上增补）：
  - 原生层硬锁**单帧最大字节上限**（`MAX_FRAME_BYTES = 256 KiB`）与**单流总积压字节上限**（`MAX_BACKLOG_BYTES = 4 MiB`，对齐 `D:J/tauriBridge.ts:976-977,1302-1313` 双维度流控，不受调用者任意放大）；
  - 客户端每消费一批帧回传显式 `ackStreamSeq({ streamId, ackSeq })` 拉取/确认，超积压上限原生层主动中止并仅发射一次终态帧（`end` 或 `error`，**终态严格唯一**）；
  - `streamId` 全局单调不可复用，处理 `cancelStream` 与自然结束的竞态（已终态再次 `cancel` 幂等返回关闭回执）；断流严禁自动重放 `POST` 写请求；原生层在 `applicationWillResignActive` / `onPause`（早于系统截屏与 JS `appStateChange({ isActive })`）先覆不透明隐私幕布并中止在途流。

#### 3.2.2 全参绑定的 `MobileDecisionConfirmation` 事务协议（闭 `C`）
- **物理分立**：与 M3 `p1tkt.v2` 插件执行票彻底分离，严禁互换；`DecisionCommitOrchestrator` 仍对决定接口携带 `X-OpcOrbit-Confirm-Ticket` 返回 `412 INVALID_TICKET_ACTION_TYPE`。
- **端到端事务闭环**：
  1. **设备表与挑战表**（Role `I` 独占 `db/migrations/0008_cross_platform_device_and_mobile.sql` + `sqlite-schema.sql` 镜像）：`wb30_mobile_device_keys` 存 `(deployment_id, tenant_id, actor_id, device_id, key_version, public_key_spki, attestation_tier, status)`；`wb30_mobile_decision_challenges` 存单次挑战（`TTL <= 60s`）；
  2. **签发即锁全参规范载荷**：调用 `POST /api/v1/native-plane1/wb30/decisions/:id/confirm-challenge` 时传入拟提交的规范动作参数 → 服务端验证权限、依据与设备活跃态，直接复用 Mac `plan.md v1.2 §3.3` 算法计算 **`canonicalAction` 与全参 `canonicalPayloadSha256`**（锁定 `projectId, decisionId, decisionVersion, actionKind, answers/selectedOption/rationale/target, evidenceManifestSha256, policyRevision`），生成不可伪造的 **`serverDisplaySummary` 与 `serverDisplaySummarySha256`**，与 `(deploymentId, tenantId, actorId, sessionId, deviceId, deviceKeyVersion, clientOperationId, expiresAtMs)` 一并入库并返回；
  3. **原生展示 + 硬件签章**：原生层直接渲染 `serverDisplaySummary`（零 JS 自由文案），调用 `LAContext` / `BiometricPrompt(CryptoObject)` 对 `canonical(challengeId || canonicalPayloadSha256 || serverDisplaySummarySha256 || serverNonce)` 签名；
  4. **服务端强制策略 + 第 ⑥ 步同事务消费**：服务端仅凭已验会话 `(clientPlatformKind, deviceId)` 与动作风险等级决定是否必验 `mobileConfirmation`（移动端高危动作缺件硬拒 `412 MOBILE_HARDWARE_CONFIRMATION_REQUIRED`）。提交进入 `DecisionCommitOrchestrator` 后严格按顺序：**① 鉴权与可见性守卫 → ② 查 `wb30_operation_aliases` 若命中同 `clientOperationId` + 同 `canonicalPayloadSha256` 已成功记录，直接返回原幂等回执（丢回包重试不需二次挑战、零多执）；命中同号异载荷直接 `409` → ③ 未命中则在单库单事务第 ⑥ 步由提交者重新计算传入载荷的 `canonicalPayloadSha256` 并逐字节比对 `challenge.canonical_payload_sha256`、验 `deviceKeyVersion` 仍有效且签名合法 → ④ 同事务标记挑战 `consumed` 并写入决定**（保留既有高危双确认；回滚零消耗、零新增决定或插件执行）。

#### 3.2.3 六端设备审计兼容迁移前置至 Wave 2 首登前（闭 `J`）
- 由 Role `I` + `A/P/U` 在 **Wave 2 首个 Windows / H5 端登录前** 合入 Strictly Additive 迁移 `db/migrations/0008_cross_platform_device_and_mobile.sql`（**零修改 `0000_f0_init.sql` 与 `0001_w2_mainnet_102.sql` 旧迁移**）：
  - 在 `sessions` 与 `devices` 表追加 `client_platform_kind TEXT NOT NULL DEFAULT 'mac_web'`（`CHECK` 覆盖 6 端 `'macos' | 'windows' | 'desktop_web' | 'ios' | 'android' | 'h5'`），同步保持旧 `device_type` 列严格满足原有 4 值 `NOT NULL CHECK`（确定性兼容映射：`macos/windows → desktop_tauri`、`desktop_web → mac_web`、`h5 → iphone_safari`、`ios/android → mobile_rn`，但审计、策略与设备信任全部以 `client_platform_kind` 为权威真源，杜绝在业务与审计层伪装旧端）；
  - 同步升级全部 5 处引用文件（`contracts/devices-recovery.ts:23-28,37-47`、`db/schema/identity.ts:75,100`、`db/schema/operations.ts:283`、`src/storage/core-state-pg.ts:254,875,919,3665,3723`、`src/policy/device-trust.ts:390`）与 `app/(auth)/login/page.tsx:50`（不再硬编码 `mac_web`）；
  - 推送 V2（`PushPayloadV2`，对齐 `packages/plane1-remote-and-push/src/mobile/**`）使用隔离测试链验证真机推送，与一期演示零真实外发账本物理分账。

### 3.3 `XADR-2` 权威契约：Windows 9 项 OS 契约、版本化匿名管道沙盒与三基线 F05（闭 `F/L/N`）

#### 3.3.1 Windows 9 项可安装/可恢复 OS 契约（摘要固化自 `v1.1` R2 `CLOSED #12`）
1. **`getrandom` 直依赖**：显式入 `apps/desktop/src-tauri/Cargo.toml` + 锁 `Cargo.lock`，覆盖自管/外接全部生成分支，单测验 OS 调用与错误传播；
2. **`TaskDialogIndirect`**：应用清单声明 `Comctl32 v6`、锁主窗 HWND、UTF-16 展示动作目标与超时取消（Windows Hello 仅辅助身份证明），并验托盘/热键冲突/关窗保活；
3. **DPAPI + Credential Manager**：按 `(WindowsUser, AppId, CanonicalDeploymentId, IssuerKeyFp, TenantId, ActorId)` 分区，严守 `CRED_MAX_CREDENTIAL_BLOB_SIZE`，测轮换与删读，失败严禁退回内存/明文；
4. **受控路径**：替换 `security.rs` 4 处 `ELOOP=62`，受控根逐级句柄 + `FILE_FLAG_OPEN_REPARSE_POINT` + 最终 `GetFileInformationByHandle` 卷/文件 ID 核对，拒保留名（`CON/PRN/NUL/COM1..`）、覆大小写/长路径/中文目录；
5. **Sidecar 进程树**：等 Mac M1 发布资源布局，仅启内置校验资源，`CREATE_SUSPENDED | CREATE_NO_WINDOW` 先入专属 Sidecar `JobObject(KILL_ON_JOB_CLOSE)` 再恢复，禁意外继承最后句柄，与沙盒分 `JobObject`；
6. **无锁冲突写者归属**：仅限 NTFS（非 NTFS `fail-closed`），写者写临时件+ADS → 显式关闭临时句柄并证写者退出 → 首次创建 `MoveFileExW(MOVEFILE_WRITE_THROUGH)` / 覆盖 `ReplaceFileW`（清旧流）→ 重开核卷/文件 ID 与 ADS，归属不明一律保锁；
7. **电源与睡眠**：`WM_POWERBROADCAST` 覆锁屏、用户切换、现代待机与在途请求，除模拟外附客户端真实睡眠证据；
8. **WebView2**：固定最低版本与引导策略，验 Windows 下 `main` / `quick-capture` 二维命令鉴权隔离；
9. **打包与签名**：`apps/desktop/package.json` 拆平台构建命令、修 `gen-icons.mjs` Windows 扩展名调用、`sign-windows-app.mjs` 全链 Authenticode + RFC 3161 时间戳，验标准（非管理员）用户安装/升级/卸载（默认 x64，ARM64 另出证据）。

#### 3.3.2 4 类 Windows 工作负载支持矩阵与版本化 `contracts/executor-ipc.ts`（闭 `F`）
- **Role `I` 前置版本化（必先于 `B3/S/Broker`）**：在 `contracts/executor-ipc.ts` 新增版本化 `win32` 传输 profile **`inherited_anonymous_pipe_pair`**（保留旧 `inherited_anonymous_socketpair` 兼容不破既有测试），明确 Win32 匿名管道单向特性：每个受控任务创建 **3 对独立单向匿名管道** `(control_rx, control_tx)`、`(data_rx, data_tx)`、`(proxy_rx, proxy_tx)`，通过 `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 仅向子进程继承必要子端句柄，显式关闭父进程侧子端副本以保障准确 EOF 回收；
- **每运行独立 `egress-proxy` 复用桥**：由于 `src/delegation/common/egress-proxy.ts:838-855` 的 `destroyAllTunnels()` 会关闭单实例全部隧道，宿主侧必须为**每次沙盒运行创建独立 loopback `egress-proxy` 实例**并与该运行的 `(proxy_rx, proxy_tx)` 管道绑定，实现**两任务并发时仅撤 A 绝不中断 B** 且撤后新增写/外发 `= 0`；
- **启动器所有权清晰化（守 `AGENTS.md:13`）**：由 **Role `I`** 明确授权 Windows 原生启动器归属在已授权的桌面原生车道（`W2-M1` 产出经签名的独立原生启动器二进制），由 `B3`（`src/worker/**`）经标准进程协议调用、`S`（`src/delegation/**`）接主机代理桥、`Broker`（`packages/plane1-plugin-broker/**`）接插件执行门、`V`（`tests/device/**`）承接真实运行验收；
- **4 类支持级别**：Sidecar（独立 Job 支持）｜ G01 Worker & M3 `.mcpb` 插件（原生 Rust `windows-sys` AppContainer + `ACTIVE_PROCESS=1` + 3 对匿名管道支持）｜ 主机 `egress-proxy` 桥（支持，0 loopback 例外）｜ **官方 CLI BYOS（`sandbox-profiles.ts:616-631` 明确保持 `fail-closed` 不支持，护一期离线预览）**。

#### 3.3.3 F05 三基线模板（闭 `N`）
- 同一模板脚本生成并锁定 4 组确定性 CSP 字符串（UTF-8 无换行）：① **D0 `#22`**：`0806a4d9`（JSON `14f1f0df`，保留既有 `tauriBridge.test.ts:126-150` 断言不破）；② **Mac M3**：`450833e9`；③ **Win HTTP 候选**：`dd85724a`；④ **Win HTTPS 候选（`useHttpsScheme: true`）**：`befa1c00`（若选 HTTPS，3 处 Origin 表同步收口，绝不只扩白名单）；若 `T2` 选无脚本结构化交互卡，Win 保持 `0806a4d9`。单文档清单与分资产两段授权规则同 `v1.1`（R2 `CLOSED #11`）。

### 3.4 `XADR-3` 权威契约：双通道入口、会话级 1s 租约、5 步唤醒与分离密钥快记（闭 `A/B/E/I`）

#### 3.4.1 公共来源判定（覆盖 6 处入口，R2 `CLOSED #02`）
- `src/http/public-origin-policy.ts` 统一服务 `app/cockpit/page.plane1.tsx`、`batch-issues/page.plane1.tsx`、`CockpitClientHost.tsx`（含非 commercial / Plane 1 / `OPCORBIT_UNIFIED_WORKSPACE` 校验）、两路 BFF 与登录/反代；保留内部 loopback 目标与默认未授权 LAN 拒绝测试。

#### 3.4.2 浏览器 Cookie BFF vs 独立受信原生网关 & 预登录 CSRF（闭 `A`）
- **浏览器路径（保 Mac `M1-Auth` 零松动）**：
  - `/api/plane1/[...path]` 与 `/api/plane1/batch-issues/[...path]` 严格要求有效 `opcorbit_session` 双 Cookie（缺 Cookie 一律 `401`）；
  - 新增 `GET /api/v1/session/csrf` 签发预登录与会话绑定的 CSRF 证明，同步在 `app/(auth)/login/page.tsx:40-55`、`features/shell/WorkbenchShell.tsx:424-437`、`app/cockpit/batch-issues/BatchIssuesClientView.tsx:38-45` 附带 CSRF 头 + 强制 Fetch Metadata + 规范 `Origin === canonicalHost` + `GET/HEAD` 零写副作用；
  - 默认浏览器响应白名单覆盖登录、切模式、错误与重定向，永不回传 `sessionToken`（在同步迁完 `w4-final-hardening.test.ts`、`w0-k1-cross-client-e2e.test.ts` 与确认 Mac `M1-Desktop` 替换 `App.tsx`/`apiClient.ts` 旧登录后同批次原子切替；旧 `apps/mobile` 在归档前保持隔离分支/停用清单，绝不用正常登录开关放宽无头 Web）。
- **独立受信原生网关（纯 Bearer，零撞 Mac 双 BFF）**：
  - 新建 `/api/v1/native-plane1/[...path]`、`/api/v1/native-plane1/batch-issues/[...path]` 与 `/api/v1/native-plane1/wb30/decisions/:id/confirm-challenge`：仅接受经硬件设备密钥注册签发的纯 `Authorization: Bearer`（携 Cookie 一律 `403 CONFLICTING_AUTH_CREDENTIALS`，不要求浏览器 `Origin`），验签 `(sessionId, deviceId, keyActive, controlEpoch)` 后向本机 loopback `Plane1RuntimeServer` 附加短时签名内部断言转发同构业务语义。

#### 3.4.3 会话级终止流、分区失效流与数学闭合的 ≤ 1s 租约（闭 `B`）
- **双事件流语义绝对分立**：
  1. `session.terminated`：严格匹配服务端授权五元组 `(deploymentId, tenantId, actorId, sessionId, serverSessionGeneration)` 且 `seq > lastAppliedSeq`；仅终止目标会话并经 `BroadcastChannel(sessionId)` 通知同会话标签页；
  2. `scope.epoch_advanced`：匹配 `(deploymentId, tenantId, scopeKind, scopeId)` 且 `epoch > localScopeEpoch`；仅冻结对应范围视图触发重验，绝不跨会话清屏或误删他账号草稿；
  3. 明确列出旧流 `/api/v1/events/stream/route.ts` 与 `src/client-runtime/offline-sync.ts:310-331` 迁出至新流后下线。
- **双代次解耦**：`serverSessionGeneration` 仅由服务端分配；`clientViewGeneration` 为本地单调递增视图代次，每次后台/锁屏/登出/中止立即递增，且 `http-cockpit-adapter.ts` 两条请求路径、`sse-client.ts`、`BroadcastChannel`、`401` 处理器与 `recordDraftRevocation()` **一律先校验 `clientViewGeneration === current`**，彻底消除迟到响应或旧帧误清。
- **数学闭合的 ≤ 1s 活跃态清屏上界**：
  - 正常推送通道预算：`服务端扇出 ≤ 100ms + 传输 ≤ 350ms + 主线程与绘制 ≤ 250ms = 700ms ≤ 1000ms`；
  - 静默断链/丢帧/自然到期兜底：独立于 15s `ip01_status` 心跳，活跃前台每 `300ms` 发起超轻量租约续期（单次有效租约 `700ms`，**到期时刻统一以发起请求瞬间的本地单调时钟 `t_req_start + 700ms` 计算**，或带时钟误差上界的签发时刻），任一时刻超时未续约即于 `≤ 250ms` 内完成隐私遮罩绘制（最坏总时延 `700ms + 250ms = 950ms ≤ 1000ms`）；迟到到达的过时续约帧**严禁解除遮罩**，必须走完整重新核验；**挂起/离线设备单列首帧唤醒门禁**，不混入活跃 1s 指标。

#### 3.4.4 原生分区迁移、本人只读重验代理与 5 步唤醒序列（闭 `E`）
- **稳定存储身份与可变端点解耦**：沿用 Mac `plan.md v1.2` 签名 `contracts/control-plane-epoch-check.ts`；原生存储键固定为 `(canonicalDeploymentId, issuerKeyFingerprint)`，可变连接端点集合 `verifiedEndpointSet` 由部署签发密钥签名下发并含轮换证明，增删端点不改变存储键；**无轮换证明的历史 `D0` origin 绑定锁保持 `locked_needs_reauth` 待核，绝不猜测移锁**；H5 单站优先，异源显式重登。
- **本人只读重验代理与授权**：在 `src/http/reverse-proxy.ts:292-299,326-348` 与 `src/http/auth-context.ts` 单列**本人只读会话重验路由与权限**（区分于仅限管理员的撤权写角色，绝不外露内部控制 token，禁止本地代次解锁）；冷热启、后台恢复、`pageshow` BFCache 与在线切网全部执行统一 5 步恢复序列（遮罩冻结 → 只读重验会话 → 丢旧缓存 → 只读回源目标版本/依据/权限 → 放行）。

#### 3.4.5 写公钥/读密钥分离的离线快记与 `localStorage` 清查（闭 `I`）
- **离线新建 vs 解锁读取分离**：本地为每个四列分区 `(deploymentId, tenantId, actorId, localKeyGen)` 派生一对分离密钥——**只写封存公钥**（断网/锁屏期间允许在**独立非敏感快记入口**加密新建未上传草稿，严禁把被隐私遮挡的敏感业务页充当快记入口）与**读解密钥**（锁屏/断网立即封存，仅前景重验后解锁查看旧未传草稿）；
- **H5 诚实边界**：H5 仅承诺**已打开页面**断网新建加密草稿，不承诺清站或未打开页断网冷启（因业务 HTML 保持 `NetworkOnly`）；
- **独立上传端点**：新增 `POST /api/plane1/wb30/personal-inbox-drafts`（服务端从已验会话推导前三列并重算 `bodySha256`，支持首次成功、同文 `200 duplicate`、异载荷 `409` 保留冲突、`tasksDelta === 0`），同步清理并按三列分区 `UnifiedWorkbench.tsx:651,709,4128` 与 `agenda.ts` / `Agenda.tsx` 既有 `localStorage` 元数据。

### 3.5 `XADR-4` 权威契约：无宿主主题解析、唯一功能中心注册表与 `R4-01`（闭 `G/H/K`）
1. **无宿主主题解析（守方向 3）**：`contracts/design-tokens.ts` 确定性生成 `src/ui/theme/tokens.css`；`X1` 在 `src/ui/theme/theme-resolver.ts` 抽离纯无宿主解析函数（Web 与 Desktop 各自注入环境，禁止共享前端导入 `apps/desktop/src/lib/themeMode.ts`）；`W2-M1` 同步调整 `apps/desktop/src/main.tsx`、`themeMode.ts:55-69`（跟系统态不再盲删属性导致样式丢失）与 `f04AndDesktopGuards.test.ts` 校验真实生成物。
2. **功能中心 5 层权限交集与唯一注册表（闭 `G`）**：复用 Mac 唯一 `wb30_plugin_registry`（零平行建表）并增第 3 轨 `'custom_connector'`；统一服务端 `workspaceOwner` 来源与业务只读态映射；按确定性 5 层顺序求交集：`① owner 系统启停 ∩ ② 适用项目范围 ∩ ③ Bot W/access（deny 优先） ∩ ④ 工具策略（允许/确认/禁用） ∩ ⑤ 写/外发恒强制审批`；统一对齐 `W/access/service.ts:834-845` 的 `permissionRevision` 版本字符串，任一层变更即失效旧授权与旧 Sheet，补重启、丢事件补读与 `409` 冲突处理。
3. **跨版本视觉差异表（`T3` · R2 `CLOSED #14`）**：桌面尺寸（`60/215–228/348` vs `64/224` vs `64/240/408`）、暗色/岗位色值、第 5 槽（「插件中心」+ 主卡 64 位指纹 vs 「功能中心」+ 指纹进可展开「核验详情」）、手机语音键（`Permissions-Policy: microphone=()` 系统听写 vs 显式开麦）与手机 4 底栏/6 项「更多」顺序均由 Product + Architect + Zane 共签唯一确定表后写入 `contracts/design-tokens.ts`，**批准前绝不放宽任何现有门槛**。

---

## §4 行为不变量、按选项分流的可执行 `Evals` 与 `FC-UX-01~09`

### 4.1 跨端核心行为不变量（`XINV-01` ~ `XINV-10`）
- `XINV-01`（单源视觉与无宿主解析）：TS 确定性生成 CSS + 无宿主 `theme-resolver.ts` + 零局部颜色覆盖 + 零工程黑话 + 项目统计与列表逐项相等 → `XE01`。
- `XINV-02`（`R4-01` 与新壳隔离）：`packages/` 目录零非 `plane1-*`、商业产物零混入 Plane 1/移动壳、共享前端零 `isMac`/`navigator.platform`/`__TAURI__`/桌面反引 → `XE02`。
- `XINV-03`（移动 4 底栏与逐元素无裁切）：`390×844` 左轨 `= 0`、精确 4 底栏、6 项「更多」与功能中心 2 列卡、逐元素可见无遮挡（不靠 `scrollWidth`）、`≥44pt` 热区、`≥16px` 输入、横屏/键盘/安全区/焦点回归与切尺寸单挂载 → `XE03`。
- `XINV-04`（5 层权限交集与六端零降级）：功能中心管理仅 `owner`、统一 `wb30_plugin_registry` 与 `permissionRevision`、任一层改权六端同步且执行点重核、写/外发恒强审批、缺依据硬锁、离线 0 审批入队 → `XE04`。
- `XINV-05`（平台能力诚实性）：非桌面四端本地 `.mcpb` 拖拽 DOM `= 0`、显式标示主控端/一体机运行、角色与能力双成立 → `XE05`。
- `XINV-06`（三基线 F05 与微卡片生命周期）：D0/M3/Win 三基线模板一致且 `child-src 'none'` 零改、3 处 Origin 表同步、微卡片清单防穿越/跨卡且撤权即关端口 → `XE06`。
- `XINV-07`（Windows 9 项 OS 与版本化匿名管道沙盒）：`executor-ipc.ts v2` 3 对单向匿名管道 + 每运行独立 `egress-proxy` + 9 项 OS 契约无锁冲突 + BYOS 维持 `fail-closed` → `XE07/XE08`。
- `XINV-08`（双通道鉴权与整页来源）：6 处入口统一公共来源、浏览器 BFF 缺 Cookie `401` + CSRF、原生走独立 `/api/v1/native-plane1/*` 纯 Bearer 禁混 Cookie、SW 仅版本化静壳缓存 → `XE09`。
- `XINV-09`（双事件流、≤ 1s 租约与分离密钥快记）：`session.terminated` 严匹五元组+`seq`、`clientViewGeneration` 先验、`300ms/700ms` 单调续租 `≤ 950ms`、5 步唤醒重验、写/读分离四列快记与 `localStorage` 全分区清理 → `XE09/XE11`。
- `XINV-10`（移动窄桥背压与全参硬件确认事务）：原生登录+单帧/总积压字节背压+`POST` 断流禁重放+`blob()` 无损+原生先覆幕布；全参 `canonicalPayloadSha256` 绑定硬件确认并在第 ⑥ 步同事务消费（禁混 `p1tkt.v2`） → `XE10/XE11`。

### 4.2 按波次与业务选项分流的可执行 `Evals` 矩阵（全项 `NOT RUN`，闭 `L`）

> 每条端到端回执必附：命令、工作目录、真实设备脱敏引用、构建 SHA、测试发现数/实跑数/跳过数（拒 `0` 执行与未知 `--suite`）、计时源与证据路径；严禁纯函数或模拟器冒充真机；所有未存在测试标 `[NEW in <真实切片名>]`。

| Eval ID | 波次与覆盖 AC / 选项分支 | 阅卷官 | 运行环境与真机分层 | 精确命令、项目/工作目录与通过阈值 | 状态 |
|---|---|---|---|---|---|
| **XE01** | Wave 1 · G1 (`AC1–2`, Token/WCAG/计算样式) | Code | 根 Vitest + `apps/desktop` Vitest + Playwright 浏览器 | 根：`pnpm vitest run tests/ui/design-tokens-single-source.test.ts` `[NEW in M1-Prep-Front]`；`apps/desktop`：`pnpm vitest run src/lib/f04AndDesktopGuards.test.ts`（验真实生成 CSS WCAG）；Playwright 验桌面/移动系统切换、显式覆盖、Portal、抽屉、legacy slot 与重载后实际 `getComputedStyle`（`>= 10` 用例，`exit 0`） | `NOT RUN` |
| **XE02** | Wave 1（随波扩展）· G4 (`AC8`, `R4-01`/护栏 ④) | Code | Repo CI（根 cwd） | `pnpm run verify:commercial-isolation && pnpm run verify:desktop-boundary && pnpm run typecheck:commercial && pnpm run check:engineering-os && pnpm run check:docs`（含全部目录/NFT/商业产物/平台嗅探/方向 3 反引/软链/本机路径负控夹具 `exit 1`，正控 `exit 0`） | `NOT RUN` |
| **XE03** | Wave 1(桌面+Web 390) + Wave 2(完整 4 底栏) · `FC-UX-01/02/08` | Code + Human | Playwright 显式 `desktop-chromium` + `mobile-chromium` + `mobile-webkit` | `pnpm playwright test --project=desktop-chromium --project=mobile-chromium --project=mobile-webkit tests/e2e/cross-platform-layout.spec.ts` `[NEW in M2-Front / 扩于 W2-H5-MobileUI]`（逐元素可见/遮挡/折行检查；验 `1380×880`、`980×640`、`768–1023`、`390×844`、横屏、键盘、安全区、焦点回归、切尺寸单挂载、项目统计=列表；Wave 2 验精确 4 底栏、6 项「更多」与功能中心 2 列卡、语音态 + 注入坏样本 `1/2/6` 必拦，`exit 0`） | `NOT RUN` |
| **XE04** | Wave 2 + Wave 3 · G3 (`AC5–6`, `FC-UX-03~07`) | Code | 多端集成（六端轮写） | `pnpm vitest run tests/cross-platform/approval-and-permission-parity.test.ts` `[NEW in W2-FC-BE]` + 多端 Playwright/原生 E2E（轮流作写端验 5 层权限交集、`permissionRevision` 同步、重启/丢事件补读、`409`、`/` 菜单 0 残留、写/外发恒强审批、缺依据硬锁、生产/外发/模型独立账恒 `= 0` + 注入坏样本 `3/4/5` 必拦，`exit 0`） | `NOT RUN` |
| **XE05** | Wave 1–3 · G4 (`AC7` 平台诚实) | Code | 多端集成（同平台不同能力可用态） | `pnpm vitest run tests/cross-platform/platform-capability-honesty.test.ts` `[NEW in M2-Front]` + E2E（验 6 端 × 角色 × 可用态：非桌面本地 `.mcpb` 拖拽 DOM `= 0`、主控端运行提示、缺失能力默认关闭，`exit 0`） | `NOT RUN` |
| **XE06** | Wave 2 · Windows F05 三基线与微卡片（**按 `T2` 分流**） | Code | `windows-latest` CI（单测）+ **Win10/11 客户端真机** | 三基线模板 `cargo test` 全绿 + `node apps/desktop/scripts/verify-native-tauri-webview.mjs --platform win32 --suite <branch>` `[扩于 W2-Win-Core]`：**若 `T2` 选脚本卡**跑 `microcard-redteam`（生效 CSP、排序、清单资产、越界/跨卡拒、吊销关端口、`while(true)` 2000ms 强拆且主窗 `≤ 100ms`）；**若 `T2` 选结构化交互卡**跑 `structured-card-only`（验任意脚本卡硬拒 + 结构化排序/三系统依据/审批全通），`exit 0` | `NOT RUN` |
| **XE07** | Wave 2 · Windows 9 项 OS 契约 & 正式匿名管道沙盒 | Code | `windows-latest` CI（单测/AppContainer）+ **Win10/11 客户端真机**（弹窗/真实睡眠/托盘） | `cargo test` + `pnpm vitest run tests/device/windows-native-sandbox.test.ts` `[NEW in W2-Win-Sandbox (V)]`（验 `getrandom` 错误传播、DPAPI 轮换删读、保留名/中文路径、分 Job 0 孤儿、无锁冲突 `CreateFileW→MoveFileExW/ReplaceFileW`+ADS 3 组 12B 对账、真实睡眠冻结、**真实任务经 3 对匿名管道+每运行独立 `egress-proxy` 桥+数据拥塞控制帧撤权+双任务仅撤 A 不伤 B+撤后 0 新增写**，保留 G01 全套原断言，`exit 0`） | `NOT RUN` |
| **XE08** | Wave 2 · Windows NSIS/MSI 标准用户干净机全链路 | Code + Human | **干净无仓 Win10/11 x64 客户端（标准非管理员用户）** | 验主程序/Node24/启动器/安装包 Authenticode + RFC 3161 时间戳 → 全新安装 → 双拓扑登录/提交/重启读回 → 原地升级 → 卸载零残留（承诺 ARM64 另出真机证据），`exit 0` | `NOT RUN` |
| **XE09** | Wave 2 · H5 整页 SSR、CSRF、双事件流 1s 租约与 H5 草稿（**按 `T4` 分流**） | Code | Real（HTTPS 反代 + 真实手机 Safari/Chrome） | `pnpm vitest run tests/auth/h5-edge-session-and-drafts.test.ts` `[NEW in W2-H5-Edge]` + 真机 E2E：**按 `T4` 选定 URL** 冷开登录→`/cockpit`→`/cockpit/batch-issues`→模式切换→刷新验 200 与真实壳身份（若 `T4` 选公网/中继先行，则验未授权 LAN 拒绝并单列 LAN 延期实测）；验 Web 响应零 Bearer、双 Cookie、预登录 CSRF、纯 Bearer 禁混 Cookie；验双会话/双标签/旧 `seq=1` 不误清/业务 `403` 不删草稿/前台卡顿+迟到续租+自然过期+跨实例+换代 `max ≤ 1000ms`（附时钟误差说明）；验 `pageshow` BFCache 5 步重验、SW 零业务缓存、H5 已开页四列草稿（换租户/清站/配额/重传）与 `localStorage` 清理，`exit 0` | `NOT RUN` |
| **XE10** | Wave 3 · 原生窄桥背压/流式 & 全参硬件确认事务 | Code + Human | **iOS + Android 真机**（标注 StrongBox/TEE 机型） | 原生 XCTest + JUnit/Instrumentation + 真机 E2E（验原生登录 0 JS 凭据、独立原生网关 `/api/v1/native-plane1/*` 跑通 `POST` 对话与审批、慢读/单帧与总积压字节背压/断网不重放写/中文跨片/`blob()` SHA-256 一致/终态唯一/锁屏中止；验设备登记撤销、服务端摘要原生展示、全参 `canonicalPayloadSha256` 校验与第 ⑥ 步同事务消费、同号异选择必拒、丢回包幂等仅 1 笔决定、移动回执禁当 `p1tkt.v2`，`exit 0`） | `NOT RUN` |
| **XE11** | Wave 3 · 推送 V2 直达 Sheet、切网与分离密钥快记 | Code + Human | **iOS + Android 真机**（隔离测试链，含无 GMS 回退） | 隔离推送测试链发 `PushPayloadV2` → 原生先于截屏覆幕布 → 冷/热启 5 步重验直达审批 Sheet；验取消生物识别、无推送权限、过期通知、换号解绑、撤权清通知栏；验同部署切网（带轮换证明）与异部署硬锁；验非敏感独立入口写公钥断网新建四列快记→重验解锁读→幂等重传（`tasksDelta=0`）→撤权清理，`exit 0` | `NOT RUN` |
| **XE12** | **Wave 1 + Wave 2 + Wave 3** · 60 秒服务端停写与当波回退演练 | Code + Human | Real（**每波仅演练当波已交付能力**） | **样式回退与紧急停写分演练**：每次先证有效授权主体**可以正常写** → 触发开关/停写 → 记录分发回执 → 验同主体在 `≤ 60s` 内被受控入口（当波已有 BFF/长连/业务审批/原生网关/插件）拒写（`503` 或 `403 CLIENT_BUILD_UPGRADE_REQUIRED`）且新增副作用 `= 0`、未受影响端正常；Wave 2 另验 SW 仅清目标 scope 的 `unregister()` + `caches.delete(version)` + 受控页重载；离线端单验租约到期与首连强升回执，`exit 0` | `NOT RUN` |

- **`FC-UX-01 ~ FC-UX-09` 全量 3 证与 6 坏样本拦截**：完整承接 `v1.1 §4.3`（R2 `CLOSED #14`），覆盖黑环标/Lucide/第 5 槽/单 `+ 添加系统`/3 列 6 卡/1380×880 抽屉收 2 列/980×640 开闭 4 图/三系统微卡片与审批/空态与单卡故障/`390×844` 4 底栏与 2 列卡/6 坏样本独立拦截，以及 `FC-UX-09` Zane 无提示 3 分钟现场盲走签认（全项 `NOT RUN`）。

---

## §5 独立并发切片 DAG（完整母图差量）与 `AGENTS.md` 精确单写责任矩阵

### 5.1 承接 Mac `plan.md v1.2` 母图的完整三梯队差量 DAG（闭 `D/H`）

> **零阻塞硬保障**：`W1-I-Contracts` 仅含无依赖纯类型，Mac 主线（Gate 0 `#22`、Gate 1 `#20/#21/#23/#24 + 0006 + core 9件锁`、`M1–M4`）绝不等待任何跨端扩展工具或 Wave 2/3 切片；若某跨端前置未齐，仅停该跨端扩展，Mac 主线照常按 `E01–E17` 推进。

```mermaid
flowchart LR
  subgraph MAC_BASE["Mac 母图前置（完整保留 plan.md v1.2 · 零省略 / 零重开 #22）"]
    G0["Gate 0 (PR #22 @ 65d5bfd6 · 不重开)<br/>纯 apps/desktop/** 骨架"]
    G1["Gate 1 (Mac 完整硬前置)<br/>1. PR #20 -> #21 -> #23(UI) -> #24(夹具) 合入<br/>2. Role I 落 db/migrations/0006_wb30_base.sql<br/>3. Role I 重锁 W/core 8文件 + core.test.ts 完整9件 SHA-256"]
  end

  subgraph W1["Wave 1 · 零阻塞护栏增量（纯契约与工具分离，不拖慢 Mac）"]
    W1_IC["W1-I-Contracts (Role I · 仅无依赖纯类型)<br/>contracts/{design-tokens,platform-capability,ui-copy-guard}.ts"]
    W1_IT["W1-I-Tools (Role I · 独立并行分支，不堵 Mac)<br/>verify-desktop-boundary / verify-commercial-isolation / generate-design-tokens"]
    M1A["Mac M1-Auth"]
    M1P["Mac M1-Prep-Front + 护栏① (X1/X3..X8)<br/>生成 tokens.css + 无宿主 theme-resolver.ts + 去局部色值"]
    M1D["Mac M1-Desktop + 护栏④ + getrandom (W2-M1)<br/>等 G0 + M1P；加 getrandom & Cargo.lock；迁 main.tsx & 旧测试"]
    M2B["Mac M2-CoreBE"]
    M2F["Mac M2-Front + 护栏②③④ (前端车道)<br/>等 M2B；DetailSurface(单挂载) + shortcutEngine + Web 390 自检"]
    M3B["Mac M3-Broker"]
    M34["Mac M3-Card & M4-Native (含 M4 前端与宿主文件释放)"]
  end

  subgraph W2["Wave 2 · Windows 桌面端 ∥ 移动 H5/PWA（待对应文件释放后并发）"]
    W2_I["W2-I (Role I · Wave 2 前置迁移与合同)<br/>0008_cross_platform_device_and_mobile.sql (6端审计前置)<br/>contracts/executor-ipc.ts v2 (pipe_pair) & http-sse.ts (403 升版码)"]
    W2_WS["W2-Win-Sandbox (I -> W2-M1启动器 -> B3 -> S -> Broker -> V)<br/>Rust windows-sys 3对匿名管道 + 每运行独立代理桥 + XE07"]
    W2_WC["W2-Win-Core & Pkg (W2-M1 · 等 M34 宿主释放 & W2-WS 启动器产物)<br/>tauri.windows.conf.json 三基线 + 9项OS + NSIS/MSI + XE06/XE08"]
    W2_FC["W2-FC-BE (模块2 · 等 M2B & M3B)<br/>功能中心 owner 5层权限 + 唯一注册表 custom_connector + XE04后端"]
    W2_H1["W2-H5-Edge (U + P-ctrl + A/P · 等 M1A & M2B & W2-I)<br/>公共来源判定(6入口) / CSRF / 独立原生网关 / 双事件流+300ms租约 / 只读 epoch-check"]
    W2_H2["W2-H5-MobileUI (前端车道 · 等 M34 前端释放 & W2-FC & W2-H1)<br/><768px 4底栏 + 悬浮搜索 + 2列卡 + BottomSheet + 已开页草稿 + SW + XE03/XE09"]
  end

  subgraph W3["Wave 3 · 移动端原生 App（先授权样片 -> 数据定 T1 -> 正式落地）"]
    W3_I_SP["W3-I-SpikeAuth (Role I · 样片前置授权)<br/>授权隔离样片目录、独立构建与 R4-01 隔离负控"]
    W3_SP["W3-Spike (同切片真机横向实测 · 可在 W2 尾段提前启动)<br/>Capacitor vs 独立 Tauri Mobile vs Expo隔离副本嵌Web -> 产实测表锁 T1"]
    W3_SH["W3-Mobile-Shell & Bridge (W2-M2 · T1 锁定后启动)<br/>独立工程/lockfile/CI + 原生登录 + OpcOrbitAuthBridge(POST流+blob+背压)"]
    W3_TX["W3-Mobile-Tx & Push (模块2 + 推送车道)<br/>全参 MobileDecisionConfirmation 第⑥步同事务 + 推送V2 + XE10/XE11/XE12 + 旧壳归档"]
  end

  G1 --> W1_IC
  G1 --> W1_IT
  W1_IC --> M1A
  W1_IC --> M1P
  G0 --> M1D
  M1P --> M1D
  M1A --> M2B
  M1D --> M2B
  M2B --> M2F
  M2F --> M3B
  M2F --> M34
  M3B --> M34
  G1 --> W2_I
  M34 --> W2_WS
  W2_I --> W2_WS
  M34 --> W2_WC
  W2_WS --> W2_WC
  M2B --> W2_FC
  M3B --> W2_FC
  M1A --> W2_H1
  M2B --> W2_H1
  W2_I --> W2_H1
  M34 --> W2_H2
  W2_FC --> W2_H2
  W2_H1 --> W2_H2
  W2_H2 --> W3_I_SP
  W3_I_SP --> W3_SP
  W3_SP --> W3_SH
  W2_H1 --> W3_SH
  W3_SH --> W3_TX
  W2_FC --> W3_TX
```

### 5.2 逐路径对齐 `AGENTS.md` 角色权属的单写责任矩阵（闭 `K`）

| 排期组 / 精确 `AGENTS.md` 角色 | 精确允许写路径（零越界通配 · 标明交接释放点） | 唯一写入者与硬规则 |
|---|---|---|
| **Role `I`（架构基础设施、契约、根布局、构建与迁移）** | `AGENTS.md`（**`CLAUDE.md` 仅验软链 `→ AGENTS.md`，禁止作为独立正文写入**）、`package.json`、`pnpm-lock.yaml`、`tsconfig.json`、`tsconfig.commercial.json`、`next.config.ts`、`playwright.config.ts`、`vitest.config.ts`、`app/layout.tsx`、`contracts/{design-tokens,platform-capability,ui-copy-guard,mobile-native-bridge,executor-ipc,http-sse,identity,devices-recovery}.ts`、`db/migrations/{0006_wb30_base,0008_cross_platform_device_and_mobile}.sql`、`db/schema/{identity,operations}.ts`、`scripts/{verify-commercial-isolation,commercial-nft-adapter,verify-desktop-boundary,generate-design-tokens}.mjs`、`.github/workflows/ci.yml`、`work/cross-platform-v0.1/**` | **Role `I` 独占**（分批串行：`W1-I-Contracts` → `W1-I-Tools` → `W2-I` → `W3-I-SpikeAuth`）；`0000..0005` 与冻结 `W/core` 9 件零修改 |
| **前端排期组（逐路径归属 `X1 / X2 / X3 / X4 / X6 / X8`）** | `X1`：`src/ui/theme/{tokens.css,theme-resolver.ts}`、`features/shell/{WorkbenchShell.tsx,wb30/{DetailSurface.tsx,PlatformCapabilityProvider.tsx,WorkbenchNav.tsx,WorkbenchNav.module.css,MobileTabBar.tsx,MobileMoreGrid.tsx}}`；`X2`：`src/client-runtime/{sse-client.ts,lifecycle-guard.ts,scoped-cache.ts,offline-sync.ts}`、`app/manifest.ts`、`public/{sw.js,icons/**}`；`X3`：`app/(auth)/login/page.tsx`、`features/today/wb30/{HomeWorkspace.tsx,home.module.css}`；`X4/X6/X8`（按各模块既定前缀）：`app/cockpit/{layout.plane1.tsx,UnifiedWorkbench.tsx,workbench.css,wb30/agenda.ts,stories/Agenda.tsx}`、`features/assignment/wb30/{chat/WorkComposer.tsx,chat/chat.module.css,turn/TurnDrawer.tsx,turn/TurnDrawer.module.css}`、`features/administration/wb30/{directory/**,profile/**}`、`packages/plane1-cockpit-ui/src/{shortcuts/shortcutEngine.ts,styles/plane1-cockpit.css}`；测试：`tests/ui/design-tokens-single-source.test.ts`、`tests/e2e/cross-platform-layout.spec.ts`、`tests/cross-platform/{approval-and-permission-parity,platform-capability-honesty}.test.ts` | 前端按 `M1-Prep-Front → M2-Front → M3-Front → M4前端释放 → W2-H5-MobileUI` 串行；严禁跨角色修改他模块前缀；零反引 `apps/desktop/src/lib/themeMode.ts` |
| **桌面原生车道（`W2-M1`）** | `apps/desktop/{package.json,vite.config.ts,tsconfig.json}`、`apps/desktop/src/{main.tsx,styles/tokens.css,lib/tauriBridge.ts,lib/themeMode.ts,lib/f04AndDesktopGuards.test.ts}`、`apps/desktop/src-tauri/{Cargo.toml,Cargo.lock,tauri.windows.conf.json,src/**}`、`apps/desktop/scripts/{gen-icons.mjs,sign-windows-app.mjs,verify-native-tauri-webview.mjs}` + 经 Role `I` 授权的 Windows 原生启动器独立二进制构建目录 | **`W2-M1` 独占**（`Cargo.lock` 与 `main.tsx` 唯一写入者）；`W2-Win-Core` 等 Mac `M3-Card`/`M4-Native` 释放后开工 |
| **网关、SSR 与控制面排期组（逐路径归属 `U / P-ctrl / A / P`）** | `U`：`src/http/{public-origin-policy.ts,auth-context.ts,reverse-proxy.ts,sse-bus.ts,runtime-state.ts,errors.ts}`、`app/api/v1/{session/route.ts,session/csrf/route.ts,session/native/route.ts,events/session-stream/route.ts,events/stream/route.ts,native-plane1/[...path]/route.ts,native-plane1/batch-issues/[...path]/route.ts}`、`app/api/plane1/[...path]/route.plane1.ts`、`app/api/plane1/batch-issues/[...path]/route.plane1.ts`、`app/cockpit/{page.plane1.tsx,batch-issues/page.plane1.tsx,batch-issues/BatchIssuesClientView.tsx,CockpitClientHost.tsx}`；`P-ctrl`：`src/control-plane/control-worker.ts`；`A/P`：`src/storage/core-state-pg.ts`、`src/policy/device-trust.ts`；测试迁出：`tests/auth/h5-edge-session-and-drafts.test.ts`、`tests/unit/w2-hardening/w4-final-hardening.test.ts`、`tests/integration/w0-k1-cross-client-e2e.test.ts` | 等 Mac `M1-Auth` 与 `M2-CoreBE` 释放 `http-cockpit-adapter.ts`（模块 2 配合改造）后开工；零放宽双 BFF 缺 Cookie `401` |
| **Windows 沙盒串行链（`B3 → S → Broker → V`）** | `B3`：`src/worker/{sandbox-runner.ts,sandbox-profiles.ts,os-runners/windows-appcontainer-runner.ts}`；`S`：`src/delegation/common/{protocol.ts,egress-proxy.ts,pipe-bridge.ts}`；`Broker`：`packages/plane1-plugin-broker/**`；`V`：`tests/device/{windows-native-sandbox.test.ts,cross-os-sandbox-evidence.test.ts}` | 严格按 `Role I (executor-ipc v2) → W2-M1 (原生启动器) → B3 → S → Broker → V` 顺序衔接 |
| **后端决定、适配器与 SQLite 镜像车道（`模块 2`）** | `packages/plane1-cockpit-runtime/src/{http-cockpit-adapter.ts,server.ts}`、`packages/plane1-cockpit-runtime/src/wb30/{feature-center/**,storage/sqlite-schema.sql}`（释放点：Mac `M2-CoreBE` 完工后由模块 2 串行同步 `0008` 镜像）、`packages/plane1-cockpit-runtime/src/decision-orchestrator/{mobile-confirmation.ts,orchestrator.ts}` | 等 Mac `M2-CoreBE` / `M3-Broker` 释放后串行追加；零改冻结 `W/core` |
| **移动端原生与推送车道（`W2-M2`）** | 经 `W3-I-SpikeAuth` 授权的隔离样片目录 → `T1` 锁定后的独立移动原生壳目录（独立 `package.json`/`pnpm-lock.yaml`/CI）、`packages/plane1-remote-and-push/src/mobile/**`（推送 V2）、`apps/mobile/**`（归档验收前冻结保持可回退） | 仅在 Role `I` 预先完成隔离门禁授权后创建目录，严禁反向侵入桌面与商业构建 |

---

## §6 风险分级、待 Zane 拍板的 4 项纯业务取舍、60s 回滚与下游交接规范

### 6.1 待 Zane 拍板的 4 项纯业务取舍（完全解耦、零技术代行；另 2 项待工程补齐分级后另呈）

- **总控方向已锁定（Zane `2026-12-31 20:14 CST` 拍板）**：**六端全部可实施、全量分梯队推进**（Wave 1 Mac+Web 零阻塞 → Wave 2 Windows ∥ H5/PWA → Wave 3 iOS+Android），工程合同 `A–P` 已在本 `v1.2` 全面补齐，不再让用户代判技术可行性。
- **当前仅需拍板以下 4 项纯业务选择（每项独立，不捆绑）**：
  1. **`T2` · Windows 桌面端微卡片首发范围**：① 首发先发**结构化只读交互卡片**（完整保留排序、三系统依据与审批，暂不开任意脚本） vs ② 首发即启用**平台隔离脚本微卡片**（工程锁单一 scheme 并跑真机红队，未过即自动停卡保对话）；
  2. **`T3` · 跨版本视觉、第五槽名称与手机语音键对齐**：① Product 与 Architect 先共签唯一视觉定版表（统一叫「功能中心」、64 位指纹收进展开详情、网页语音走系统输入法听写不开麦）呈你终审 vs ② 严格按宪法 `v0.2` 文本改代码与 Mac 验收尺寸并明确批准网页开启麦克风权限；
  3. **`T4` · 手机网页（H5）首发接入范围**：① 首发先做**可信公网或中继加密接入**（零局域网自签证书维护负担） vs ② 首发即支持**无公网纯局域网加密直连**（一体机维护局域网证书与身份） vs ③ 允许局域网与公网中继分双域（跨网显式重登并分域存草稿）；
  4. **`T1` · iOS / Android 移动端载体定版方式**：① 先批**单切片真机横向样片**（同一业务切片+同一对真机对比三类跨端载体）凭实测数据再拍板 vs ② 跳过横向实测直接预选网页壳路线（Capacitor） vs ③ 跳过横向实测直接预选其他路线（独立 Tauri Mobile 或既有 Expo 壳隔离副本嵌 Web 核心）。
- **另 2 项后续业务规则（待工程在 Wave 2/3 给出可验证分级档位后单独呈报，绝不与上述 4 项混淆）**：`T5`（无合格硬件设备可见范围与审批转交规则；拒推送时的主动查看入口）与 `T6`（未上传离线快记的可读/可编辑时长档位与清站丢失容忍度；业务敏感视图继续独立守 1 秒撤权与失联遮罩目标）。

### 6.2 全梯队 60 秒服务端停写与客户端回退矩阵（废止 `426`，先证授权写再停写，闭 `M`）
- **计时与验证原则**：**样式回退与紧急停写严格分演练**；每次紧急停写演练必须先证**有效授权主体可正常写入** → 触发停写开关/版本门禁 → 收到分发回执 → 验**同主体在 `≤ 60s` 内被受控入口拒写**（维护停写用标准 `503 WRITE_MAINTENANCE_MODE`；旧端强制升级用标准 **`403 CLIENT_BUILD_UPGRADE_REQUIRED`**，彻底废止违反 HTTP/2 RFC 9113 的 `426`）且新增副作用 `= 0`、未受影响端正常；离线端单列租约到期与首连强升回执；SW 清理限定本站目标 scope，依次执行 `self.registration.unregister()` + `caches.delete(versionedCacheKey)` + 受控页重载，保留无关注册；前向安全基线严禁 `git revert`。

### 6.3 仓内 `work/cross-platform-v0.1/` 同步与无循环双哈希索引规范（闭 `P`）
- 本阶段纯只读，零改动目标代码仓；
- 进入 `Build` 前由 Role `I` 落盘 `work/cross-platform-v0.1/` 三件套（零本机路径、零凭据前缀）：
  - `intent.md`（`<= 80` 行、5 标准节、零 DDL）；
  - `spec.md`（前 40 行含 `## 0. Policy Conflicts & Areas of Concern`、必含独立 **`## Evals`** 节、未定项如实标状态绝不虚标 `0 BLOCKED`）；
  - `plan.md`（本文件脱敏副本，首部仅记录外部权威版哈希；**不把副本自身哈希回填进副本正文防自引用循环**，外部版 SHA-256 与仓内副本 SHA-256 并列登记在独立索引 `work/cross-platform-v0.1/hash-index.json` 并按落盘字节回读），跑绿 `pnpm run check:engineering-os` 与 `pnpm run check:docs`。

### 6.4 外循环复审止损记录与下游分阶段 `6+2` 交接契约
- **两轮止损留痕**：本蓝图已完成 R1（`61b0d075`）+ R2（`096c399b`）两轮跨家族异构盲审并按硬上限停表；本 `v1.2` 已逐条闭合 R2 全部 16 项（`A–P`），待 Zane 拍板 4 项纯业务取舍后即按以下 `6+2` 契约分阶段发往 `bot:Orca's CoS` 排重路由 `bot:Engineer`：
  1. `repo`：`zanehu-ai/opcorbit-harness`（承接 Mac 母图 Gate 0 `#22@65d5bfd6` 与 Gate 1 `#20/#21/#23/#24 + 0006 + core 9件锁`）
  2. `goal`：按 Zane「六端全部可实施」批复与 `T1–T4` 拍板结果，零阻塞注入 Wave 1 四条防返工护栏，并发实施 Wave 2（Windows 桌面端 ∥ 移动 H5/PWA 4 底栏）并按样片实测交付 Wave 3（iOS + Android 原生壳）
  3. `scope_and_write_paths`：严格按 §5.2 `AGENTS.md` 精确角色权属与释放条件分批派单，零跨角色越界、零撞 Mac 在途切片
  4. `invariants_and_constraints`：`XINV-01 ~ XINV-10`、零改 `0000..0005` 与冻结 `W/core` 9 件、严守 `AGENTS.md:9` 与 `R4-01`、严守 F05 三基线与 `child-src 'none'` 零放宽、浏览器 BFF 与原生纯 Bearer 路由物理分立
  5. `acceptance_and_evals`：按波次与选择分支执行 `XE01–XE12`、`FC-UX-01~09` + 6 坏样本独立拦截、附真实设备/构建 SHA/发现与实跑数回执、`Omission Slot (N–P)` 全部带入对应 Build 验收单
  6. `non_goals_and_redlines`：不覆盖 `Cargo/BuyCN` 与微信小程序；不暂停/重开 Mac `#22` 或省略原 Gate 1；移动端不做本地 `.mcpb` 拖拽与本地子进程；不维护多套独立 UI；不借 Wave 2 开启一期真实 BYOS；不合并未批准 PR
  7. **`lane`**：`L2`（通道 2 · `Spec & Evals-Driven`）
  8. **`upstream_lock`**：`constitution=six-platform-design-constitution-v0.2.md@052ac958 + real_audit=real-code-ui-audit.md@36a27912 + ui_ac=ui-ux-acceptance-v0.2.md@22bdd43c + mac_plan=opcorbit-mac-v0.1/plan.md@6fa4e0ce + r2_review=cross-platform-v0.1/plan-review-r2.md@096c399b + plan=cross-platform-v0.1/plan.md@<实算sha8>`
