## 0. Policy Conflicts & Areas of Concern

> [!CAUTION]
> 以下四项政策冲突与架构取舍均已裁决为 `Status: RESOLVED`；涉及默认开启、对外客户交付或切换多进程 PG18 实表仓储时须重新裁决。

### C01 默认开关关闭范围与 IP01 审阅者权限隔离

Status: RESOLVED

- 规则来源：[`AGENTS.md`](../../AGENTS.md)（默认 `/cockpit` 零回归、双平面隔离）与 [`docs/engineering-os.md`](../../docs/engineering-os.md)（L2 硬化与 60 秒可回滚）。
- 裁决：前后端共用显式开关 `OPCORBIT_UNIFIED_WORKSPACE === '1'`（默认关闭）；关闭时不实例化 WB30 运行时、不写 `wb30-state.json` 且 `/api/plane1/ip01/wb30/**` 统一返回 `404`；开启时 IP01 `reviewer` 访问 `/wb30/**` 同样返回 `404`（由 `packages/plane1-cockpit-runtime/tests/wb30/wb30-security-gate.test.ts` 守卫）。

### C02 新建对话默认空间归属（2A）与停用 Bot 发起入口形态（2B）

Status: RESOLVED

- 规则来源：[`contracts/design-tokens.ts`](../../contracts/design-tokens.ts)（诚实状态与无障碍）与 [`tests/e2e/web/wb30/api.md`](../../tests/e2e/web/wb30/api.md)（空间隔离与停用限制）。
- 裁决：新建对话（`C01`）默认落 **`个人空间`**，按空间隔离草稿且绝不混入项目历史；停用 Bot 在目录与档案页保留原生 `disabled` 按钮并就近展示停用原因，侧边栏与 `@` 选人排除停用 Bot。

### C03 单进程原子快照持久化与 PG18 DDL 资产口径

Status: RESOLVED

- 规则来源：[`BETS.md`](../../BETS.md) Anti-Bets（禁止将静态资产宣称为生产实表读写）与 [`AGENTS.md`](../../AGENTS.md)（诚实披露验证边界）。
- 裁决：当前运行期持久化为单进程原子快照文件 `wb30-state.json`（tmp + `fsync` + `rename`），默认时钟采用实时 `SystemClock('Asia/Shanghai')` 且重启不倒流；`packages/plane1-cockpit-runtime/src/wb30/migrations.sql`（33 表 / 60 索引）作静态 append-only PG18 DDL 资产，尚未切换为在线 SQL 实表仓储。

### C04 `W-v1` 独立验收套件与主干 CI 隔离边界

Status: RESOLVED

- 规则来源：[`tests/e2e/web/wb30/README.md`](../../tests/e2e/web/wb30/README.md) 与 [`tests/e2e/web/wb30/api.md`](../../tests/e2e/web/wb30/api.md)（`W-v1` 原件 0 字节改动）。
- 裁决：保持 `tests/e2e/web/wb30/**` 原件不动，根 `playwright.config.ts` 忽略 `**/web/wb30/**`，由 `tests/e2e/web/wb30/playwright.config.ts` + `tests/support/wb30-fixtures/**` 29 组夹具独立验收；`F1–F6` 单测与 `F8 Mode 2` 入主干 CI。

## 1. System Boundaries & State

- **意图基准**：见 [intent.md](intent.md)。`WB1230`（`app/cockpit/` + `features/*/wb30/`）为唯一 UI 定稿基线。
- **8 域无环装配**：按 `A4 -> A1 -> A3 -> A2 -> B1 -> B2 -> B3 -> B4` 装配 47 条路由与 4 条跨切片端口；`wb30/core/*` 冻结区受 `tests/contracts/wb30-core-freeze-guard.test.ts` SHA-256 守卫。
- **时钟与持久化**：运行期默认 `SystemClock('Asia/Shanghai')`；29 组夹具在 `tests/support/wb30-fixtures/seeder.ts` 显式注入确定性时间戳，与实时时钟解耦。

## 2. F1–F9 闭环、2A/2B 与 `W-v1` Type-B 裁决摘要

| 范围 | 状态 | 核心落点与不变量 |
| :--- | :---: | :--- |
| `F1–F6` 核心治理 | **CLOSED** | 未确认发送经 `GET /wb30/operations/:id` 恢复（`F1`）；仅 `verified === true` 展示原话（`F2`）；引用缺失返回 `undefined` 不替代（`F3`）；目录拆分 `lifecycle`/`runtime`/`capability` 且 `unknown` fail-closed（`F4`）；快捷建议不静默覆盖草稿（`F5`）；离线通道明确标注「0 真实模型调用」（`F6`）。 |
| `F7–F9` 夹具/CI/缩放 | **CLOSED** | 29 组隔离源只读 `/__acceptance/readback`（`F7`）；Mode 1/Mode 2 双模式回归入 CI（`F8`）；200% 原生缩放零横向溢出且 54 字 BYOS 提示完整可见（`F9`）。 |
| `2A/2B` & `W-v1` Type-B | **RESOLVED** | 已闭环 `2A`（默认个人空间）、`2B`（停用 `disabled` + 原因）、序数 `aria-label`（`B-03`）、合成用量披露（`B-06`）与「返回决定」控件（`B-07`）；剩余 7 项 `W-v1` 选择器/文案差异（`C2-B-01..07`）留待 `W-v2` 对齐，业务计数与安全断言不放宽。 |

## 3. Executable Evals & Verification

| Eval ID | 阅卷官 | 环境 | 命令 / 场景与通过阈值 | 实现方自测 | 独立方复验 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `E01` | Code | Real Node 24 + AST | `pnpm run check:engineering-os` & `node --test tests/engineering-os/check-engineering-os.test.mjs`（exit 0，零泄露/零死链/零日期炸弹） | PASS | CI `verify` |
| `E02` | Code | Real `+400d` 偏移 | `pnpm run test:time-travel`（全仓 + 11/11 `@opcorbit/plane1-*` exit 0） | PASS | CI `verify` |
| `E03` | Code | Real TS + Vitest + Next | `check:docs`、`verify:commercial-isolation`、`verify:desktop-boundary`、`typecheck`、`typecheck:commercial`、`test:contracts`、`WB30 F1-F6`、`plane1-*`、`wb30-core-freeze-guard`、`gitleaks=0` | PASS | CI `verify` |
| `E04` | Code | Real 29 隔离源 + Offline Stub | `pnpm exec tsx tests/support/wb30-fixtures/preflight.ts`（29/29 PASS、`realModelCalls === 0`、`sentInvites === 0`） | PASS | `W-v2` 套件 |
| `E05` | Code + Human | Real Chromium 本地预览 | 2A/2B 交互、54 字 BYOS 提示完整匹配、0 Console / 0 Page / 0 404 错误 | PASS | Owner 验收 |

## 4. Seven Principles Alignment

| 原则 | 具体做法与证据 |
| --- | --- |
| Poteto Pyramid / Code is Memory | 商业隔离、冻结区 SHA-256、0 死链与 `+400d` 时钟确定性全部由静态/自动化门禁守卫，`F1–F9` 均沉淀为可复跑测试。 |
| Shift Left / Verification-first | 4 项政策冲突（`C01–C04`）先行裁决并附可执行反例（Flag OFF 404、reviewer 404、29 组只读回读）。 |
| Inner / Outer Loop & Orchestration | 隔离 worktree 跑通全量本地门禁（内循环），CI 与独立只读复核把关（外循环）；按双平面边界分工。 |
| Three Elemental Skills | 回链 [`intent.md`](intent.md#5-three-elemental-skills)：遵循 [`contracts/design-tokens.ts`](../../contracts/design-tokens.ts) 与静音诚实原则，服务 [`BETS.md`](../../BETS.md) 赌注 1 & 2，以 `E01–E05` 实测证据裁决。 |
