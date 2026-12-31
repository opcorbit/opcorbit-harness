## 0. Policy Conflicts & Areas of Concern

> [!CAUTION]
> 以下所有政策冲突与架构取舍均已完成裁决并标注 `Status: RESOLVED`；涉及默认开启、对外客户交付或切换多进程 PG18 实表仓储时，须重新交 Role `I` 裁决。

### C01 默认开关关闭范围与 IP01 审阅者权限隔离

Status: RESOLVED

- 规则来源：`AGENTS.md` §1/§4（默认 `/cockpit` 零回归、零越权）；`docs/engineering-os/lanes.md`（通道 2 硬化与 60 秒无副作用回滚）。
- 影响：若仅前端门控而后端路由与状态落盘无条件生效，默认部署将产生额外状态文件且 IP01 `reviewer` 令牌可能读取 Owner 项目空间数据。
- A：仅在前端 `app/cockpit/page.plane1.tsx` 读取 `OPCORBIT_UNIFIED_WORKSPACE === '1'`。
- B：前后端共用同一显式开关 `OPCORBIT_UNIFIED_WORKSPACE === '1'`（默认关闭）；关闭时后端不构造 WB30 运行时、不落盘 `wb30-state.json` 且 `/api/plane1/ip01/wb30/**` 统一返回 `404`；开启时 IP01 `reviewer` 访问 `/wb30/**` 同样返回 `404` 且零 `grantActor`。
- 裁决：采用 B（由 Role `I` 与独立只读盲审 R1 共同确认，见 `packages/plane1-cockpit-runtime/tests/wb30/wb30-security-gate.test.ts`）。若未来产品开放审阅者只读视图，须另行定义最小字段投影并重新裁决。

### C02 新建对话默认空间归属（2A）与停用 Bot 发起入口形态（2B）

Status: RESOLVED

- 规则来源：`DESIGN.md`（诚实状态、可发现性与无障碍）；`tests/e2e/web/wb30/api.md`（个人与项目空间零混入、停用 Bot 不可发起）。
- 影响：新建对话默认落项目空间会导致草稿与个人试探误入项目记录；隐藏停用 Bot 按钮会降低停用原因可发现性。
- A：新建对话默认进入上次项目；停用 Bot 卡片与档案页直接隐藏「新建对话」按钮。
- B（2A + 2B）：新建对话（`C01`）默认落 **`个人空间`**，提供懒加载授权空间选择器与按空间独立草稿隔离，个人会话绝不混入项目记录与项目搜索；停用 Bot 在 `B06` 目录与 `B08` 档案页保留原生 `disabled`「新建对话」按钮并就近展示后端停用原因，侧边栏与 `@` 选人持续排除停用 Bot。
- 裁决：采用 B（由项目 Owner 明确拍板 2A/2B，配合 B-03 序数无障碍名、B-06 诚实用量文案与 B-07「返回决定」控件一并合入 `PR2`）。

### C03 单进程原子快照持久化与 PG18 DDL 资产口径

Status: RESOLVED

- 规则来源：`BETS.md` Anti-Bets（禁止将替身/静态资产宣称为生产实表读写）；`AGENTS.md` §4（诚实披露验证边界）。
- 影响：若将已通过 PG18 语法校验的 `migrations.sql` 误报为生产在线读写仓储，会误导并发扩展与容灾预期。
- A：在 PR 说明中宣称已完成 PG18 33 张实表在线读写。
- B：如实标明当前运行期持久化为 **单进程本地原子快照文件 `wb30-state.json`（tmp + fsync + rename）**，配合各域 `schema.sql` 与 `packages/plane1-cockpit-runtime/src/wb30/migrations.sql`（33 表 / 60 显式索引）作为静态 append-only PG18 DDL 审计资产，尚未切换为 PG18 原生 SQL 实表仓储；默认运行期时钟采用实时 `SystemClock('Asia/Shanghai')`，重启恢复快照时绝不倒回时钟。
- 裁决：采用 B（在 `PR1a` / `PR1b` / `PR2` / `PR3` 全部回执中统一诚实声明；多进程部署前须完成 PG18 原生 SQL 仓储切换并重新验收）。

### C04 `W-v1` 独立验收套件与主干 CI 隔离边界

Status: RESOLVED

- 规则来源：`tests/e2e/web/wb30/README.md` 与 `api.md`（`W-v1` 原件 0 字节改动、需 29 组隔离目标 `WB30_TARGETS` 驱动）；`AGENTS.md` §4（主干默认 Playwright 套件不得误报 BLOCKED）。
- 影响：若根 `playwright.config.ts` 自动扫描 `tests/e2e/web/wb30/wb30.spec.ts`，开发者运行默认 E2E 会遇到 29 个无目标 `BLOCKED`。
- A：改动 `W-v1` 原件或放宽业务断言以适配默认 Playwright。
- B：保持 `tests/e2e/web/wb30/**` 0 字节改动，在根 `playwright.config.ts` 添加 `testIgnore: ['**/web/wb30/**']`，由独立 `tests/e2e/web/wb30/playwright.config.ts` 配合 `tests/support/wb30-fixtures/**` 29 组夹具执行验收；`F1–F6` feature 单测与 `F8 Mode 2` 规格正式进入主干与 CI。
- 裁决：采用 B（已由 `PR2` / `PR3` 分别落地并实证 `playwright test --list` 命中 `wb30.spec.ts` = 0）。

---

## 1. System Boundaries & State

- **意图基准**：见 [同目录意图](intent.md)。本规格对应 `OOH-WB1230-BE` 统一工作台后端投影、显式开关 UI 壳及 29 组隔离验收夹具（`L2` 通道 2 硬化）。
- **默认关闭门控**：环境变量 `OPCORBIT_UNIFIED_WORKSPACE` 默认为 `0`。关闭时前端维持既有 Stage 01 `/cockpit` 壳层，后端不实例化 WB30 运行时、不写 `wb30-state.json`、全部 `/api/plane1/ip01/wb30/**` 返回 `404`。
- **8 域无环装配**：按 `A4 (Directory) -> A1 (Thread) -> A3 (Evidence) -> A2 (Home) -> B1 (Role) -> B2 (Access) -> B3 (Model) -> B4 (Knowledge)` 装配 47 条无冲突路由与 4 条跨切片端口；5 个冻结核心契约文件保持 `CONTRACT_SHA256 = 6e9a010aed0afda76918350140a66dabc5c3dc80a1fac1773ca5d4c580013843` 零漂移。
- **实时时钟与确定性夹具分离**：
  - 生产/预览默认注入 `SystemClock('Asia/Shanghai')`，全部 12 处旧硬编码日期回退已清零（`src/wb30/` 排除 `test-harness.ts` 零残留），重启加载快照绝不覆写运行期实时时钟；
  - 29 组确定性验收夹具在 `tests/support/wb30-fixtures/seeder.ts` 显式传入 `initialIso: '2026-12-31T01:00:00.000Z'` 与确定性时间戳，与默认实时时钟解耦。
- **本地原子快照持久化实情**：
  - 单进程运行期写入经串行事务队列与 `structuredClone` 回滚保护，落盘采用 `wb30-state.json` 临时文件 + `fsync` + 原子 `rename`；
  - `packages/plane1-cockpit-runtime/src/wb30/migrations.sql`（33 表 / 60 显式索引，零 `DROP`/`ALTER`/`TRUNCATE`/`DELETE`）已在真 PG18.6 空库与升级库验证幂等通过，当前仅作静态 DDL 演进资产，**尚未作为在线运行时 SQL 仓储**。

---

## 2. F1–F9 闭环记录、2A/2B 交互口径与 `W-v1` Type-B 裁决表

### 2.1 `F1–F9` 专项闭环记录

| 编号 | 风险焦点 | 闭环状态 | 核心落点与验证方式 |
| :--- | :--- | :---: | :--- |
| `F1` | 已有会话未确认发送无法查证恢复 | **CLOSED** | `GET /wb30/operations/:id` 回读驱动 `resolveUnconfirmed`（`committed` 仅清匹配 revision、`rejected` 解锁、`pending/unknown` 保持锁定），由 `thread.test.ts`、`submission.test.ts`、`chat/tests/browser.test.mjs` 实证。 |
| `F2` | 决定摘要冒充原始请求原话 | **CLOSED** | `HomeWorkspace.tsx` 仅在服务端 `verified === true` 时展示「原始请求」，否则诚实展示「决定摘要」，由 `f2-original-source.test.tsx` 实证。 |
| `F3` | 来源关联缺失时错落到末条消息 | **CLOSED** | `app/cockpit/wb30/scope.ts` 与 `thread/service.ts` 严格分离 `sourceMessageId` 与 `replyMessageId`，未命中返回 `undefined` 绝不替代。 |
| `F4` | 目录计数与停用/离线语义混杂 | **CLOSED** | `directory/mapping.ts` 拆分 `lifecycle`、`runtime` 与 `capability`，`unknown` 保持 fail-closed 不授能力，由 `mapping.test.ts` 与 `directory.test.mjs` 实证。 |
| `F5` | 快捷建议覆盖已有未发草稿 | **CLOSED** | `chat/submission.ts` 在草稿非空时默认非破坏性追加或要求显式确认替换，取消保留 100% 原文。 |
| `F6` | 离线通道与配置模型标签混同 | **CLOSED** | 明确分开展示配置模型与实际执行通道「本地离线模拟通道（0 真实模型调用）」，且静态 AST 扫描保障 `src/wb30/**` 零网络外调模块。 |
| `F7` | 29 组独立验收夹具与动态回读 | **CLOSED（夹具侧）** | `tests/support/wb30-fixtures/**` 提供 29 组隔离源（`45101–45129`）与严格只读 `/__acceptance/readback`（动态推导 `sentInvites` 与执行器 `realModelCalls`），29/29 `preflight.ts` 全绿；`W-v1` 原件 0 字节改动，7 项 Type-B 语义差异留待 `W-v2` 对齐。 |
| `F8` | 双模式回归与主干 CI 覆盖 | **CLOSED** | 保留 `ip01-web-01-cold-open.spec.ts` 0 改动（Mode 1），新增仓内 `ip01-web-01-unified-workspace.spec.ts`（Mode 2，含 reviewer 直连 `/wb30/**` 404 断言），并在 `.github/workflows/ci.yml` 增量加入 `Run WB30 F1-F6 feature tests`。 |
| `F9` | 原生 200% 缩放零溢出与 BYOS 可见 | **CLOSED** | 原生 `1440×900` 200% 缩放下（逻辑 `720×450 @ DPR 2`）8/8 核心页与 2A/2B 增量页面均零横向溢出，54 字 BYOS 提示完整无遮挡无裁切。 |

### 2.2 `2A / 2B` 产品交互口径与 Opus §4 小修

- **`2A`（新建对话默认个人空间）**：`C01` 新建对话默认落 **`个人空间`**；空间面板按需懒加载当前 Bot 的后端授权空间，支持在个人空间与已授权项目间切换并按空间独立保留草稿；从项目页显式发起时预选该项目；个人空间会话不附 `projectId` 且绝不混入项目历史与项目搜索。
- **`2B`（停用 Bot 保留禁用态与原因）**：`B06` 目录「已停用」与 `B08` 停用档案页保留原生 `disabled`「新建对话」按钮并就近显示后端原因文案；侧边栏快捷列表与 `@` 选人面板持续排除停用 Bot，前后端维持 `retiredStartAllowed === false`。
- **Opus §4 产品小修**：`B-03` 为 `ChatWorkspace` `<article>` 补齐序数化无障碍名（`首轮用户消息` / `<Bot名>首轮回复` / `第 N 轮…`）；`B-06` 更新 `B07` 配置生成披露为「离线合成草稿 · 记 1 笔合成用量（0 真实模型调用）」；`B-07` 在 `H02`「定位到项目原话」跳转后于对话区顶部提供「返回决定」控件并归还焦点。

### 2.3 7 项 `W-v1` Type-B 裁决表（`C2-B-01` .. `C2-B-07`）

| 编号 | 观察差异 | 裁决归属 | 处置与不变量底线 |
| :--- | :--- | :--- | :--- |
| `C2-B-01` | H01 `/早上好/` 实时问候、装饰图 `aria-hidden`、侧栏待办角标精确名 | **`W-v2` 对齐** | 问候由测试层冻结浏览器时钟；装饰图维持 `aria-hidden`（WCAG 1.1.1）；侧栏改为前缀匹配；业务计数断言 `2/6/2` 不放宽。 |
| `C2-B-02` | ① C01 默认进入空间；② 离线模拟通道标签与团队 API 正则 | **① 改产品（2A 已闭环）；② `W-v2` 对齐** | ① 产品已改为默认 `个人空间`；② 维持 `F6` 诚实离线标注，`W-v2` 在 `WB30_OFFLINE_SYNTHETIC=1` 下接受离线模拟标签。 |
| `C2-B-03` | C02/C03 消息组无障碍名需区分轮次与发送者 | **改产品（已闭环）** | `ChatWorkspace` 已按 `api.md` 落地序数化 `aria-label`（`首轮用户消息` / `研究员首轮回复` / `第 N 轮…`）。 |
| `C2-B-04` | C04「执行记录」与「查看进度」；C03「关闭本轮详情」与「关闭」 | **`W-v2` 对齐** | 等价可达控件与更优无障碍名，`W-v2` 限定在面板内前缀匹配，保留焦点回归断言。 |
| `C2-B-05` | ① Bot 卡片按钮含操作前缀；② 停用 Bot 隐藏按钮对 `disabled` | **① `W-v2` 对齐；② 改产品（2B 已闭环）** | ① `W-v2` 在卡片作用域内正则匹配 Bot 名；② 产品已改为原生 `disabled` + 就近停用原因。 |
| `C2-B-06` | ① B07 弹窗诚实用量告知；② 原生 `<select>` 模板控件 | **① 改产品（已闭环）；② `W-v2` 对齐** | ① 文案已补齐「记 1 笔合成用量（0 真实模型调用）」；② `W-v2` 使用原生 `selectOption`。 |
| `C2-B-07` | ① H02 缺「返回决定」；②「稍后处理」对「稍后提醒」、同名拆分按钮与右栏几何 | **① 改产品（已闭环）；② `W-v2` 对齐** | ① 已补「返回决定」控件与焦点归还；② 保持诚实「稍后处理」文案，`W-v2` 按作用域与实际 landmark 对齐。 |

---

## 3. Split-PR 四批演进索引

| 批次 | 分支名 | Base 分支 | 范围摘要 | 回滚与状态边界 |
| :--- | :--- | :--- | :--- | :--- |
| **`PR1a`** (`#20`) | `feat/wb30-pr1a-runtime-wave-a` | `main` | WB30 核心契约 + Wave A1–A4 后端、默认关闭门控、IP01 reviewer 404、`SystemClock` 实时时钟与防倒流 | 默认 Flag OFF 零副作用，单次 `git revert` 可回滚 |
| **`PR1b`** (`#21`) | `feat/wb30-pr1b-runtime-wave-b` | `feat/wb30-pr1a-runtime-wave-a` | Wave B1–B4 持久化路由、47 路由无环装配、4 条跨切片端口、Wave B 10 处旧日期清零与 33 表 append-only DDL | 默认 Flag OFF 零副作用，单次 `git revert` 可回滚 |
| **`PR2`** (`#23`) | `feat/wb30-pr2-optin-workbench-ui` | `feat/wb30-pr1b-runtime-wave-b` | 显式开关统一工作台 UI 壳、2A/2B 交互与 B-03/B-06/B-07 修复、`R4-01` 纯类型契约抽离、`F8 Mode 2` 与 CI 增量 F1–F6 门禁 | 默认 `OPCORBIT_UNIFIED_WORKSPACE=0` 零挂载，单次 `git revert` 可回滚 |
| **`PR3`**（本批次） | `feat/wb30-pr3-acceptance-fixtures-and-work-index` | `feat/wb30-pr2-optin-workbench-ui` | 29 组隔离验收夹具与动态只读回读、`W-v1` 原件（0 字节改动）、根 `playwright.config.ts` `testIgnore` 与本 `work/wb1230-workbench/` 索引 | 纯测试与工程索引资产，零生产代码变更，单次 `git revert` 可回滚 |

---

## 4. Executable Evals & Verification

| Eval ID | 阅卷官 | 环境 | 命令 / 场景与通过阈值 | 实现方自测 | 独立方复验 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `E01` | Code | Real Node 24 + TS + AST 守卫 | `node scripts/check-engineering-os.mjs` 与 `node --test tests/engineering-os/check-engineering-os.test.mjs`；退出码 `0`，零公开仓泄露、零硬编码过期炸弹 | PASS (exit 0) | GitHub Actions `CI / verify` |
| `E02` | Code | Real `+400d` 时间旅行预加载 | `pnpm run test:time-travel`；全仓 + 11/11 `@opcorbit/plane1-*` 在 `+400d` 偏移下退出码 `0`，且默认运行时 `SystemClock` 不被快照 `clockIso` 倒回 | PASS (exit 0) | GitHub Actions `CI / verify` |
| `E03` | Code | Real TypeScript + Vitest + Next.js Build | `check:docs`、`verify:commercial-isolation`、`typecheck`、`typecheck:commercial`、`test:contracts`、`11/11 @opcorbit/plane1-*` `typecheck` & `test`、`WB30 F1-F6` feature 测试、`OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT=1 pnpm run build`、`gitleaks`（0 leaks）；退出码 `0` | PASS (exit 0) | GitHub Actions `CI / verify` |
| `E04` | Code | Real PG18 + 29 隔离源 + Offline Stub 执行器 | `pnpm exec tsx tests/support/wb30-fixtures/preflight.ts`；29/29 场景全部 PASS、初始与动作后 RFC 6901 回读 100% 匹配、`realModelCalls === 0`、动态 `sentInvites === 0`、安全头 405/403/401 全过、临时端口彻底回收 | PASS (29/29) | 独立 `W-v2` 验收套件复用同一夹具 |
| `E05` | Code + Human | Real Chromium + 本地独立预览（离线 Stub 执行器） | `preview-3041.ts --start` + `--smoke`；HTTP 200、14/14 WB30 API 200、B09–B12 零不可用占位、54 字 BYOS 提示原文匹配、0 Console / 0 Page / 0 404 错误，2A/2B 实时交互人工可检 | PASS (exit 0) | Owner 实时预览验收与合并拍板 |

---

## 5. Seven Principles Alignment

| 原则 | 具体做法与证据 |
| --- | --- |
| Poteto Pyramid | 静态门禁拦截 R4-01 商业隔离、冻结契约漂移、公开仓泄露与硬编码日期；运行时门控守卫 Flag OFF 404、IP01 reviewer 404 与四层权限求交；政策取舍记录于 `§0 C01–C04`。 |
| Code is Memory | 全部 `F1–F9` 修复与 `2A/2B` 裁决沉淀为仓内 Vitest / Node / Playwright 自动化断言与 29 组隔离夹具，对应 `E01–E05`。 |
| Shift Left | 在合入主干前完成 5 项政策冲突裁决、负例校验（越权/过期/并发冲突/409/禁用写）与 `+400d` 时钟确定性门禁。 |
| Verification-first | 以冻结契约 `CONTRACT_SHA256`、`W-v1` 不可变原件及 29 组只读回读指针先行定义验收门槛，禁止硬编码预置成功常量。 |
| Inner / Outer Loop | 实现方在隔离 worktree 跑通全量本地门禁（内循环）；异构盲审 R1 提出 4 项 P1 并全部闭环，四批堆叠 PR 交由 GitHub Actions 与维护者人工拍板（外循环）。 |
| Skill-based Orchestration | 后端 Wave A/B、UI 2A/2B、隔离夹具与拆分推单按独占目录与串行总装分工推进，共享入口由 Role `I` 统一登记。 |
| Three Elemental Skills | 回链 [`intent.md`](intent.md#5-three-elemental-skills)：遵循 `DESIGN.md` 诚实静音原则、服务 `BETS.md` 赌注 1 & 2、以 `E01–E05` 实测证据而非主观评分驱动合入决策。 |
