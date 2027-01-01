# Engineering OS · 研发操作系统

从 [90-Day Bets](../BETS.md) 选定赌注与 Go/Kill 指标，按风险分流通道，以 Poteto Pyramid 倒金字塔将约束前置到类型、静态门禁与可执行 Evals，并把公开证据留痕在 PR 回执中。目录归属与红线见 [AGENTS.md](../AGENTS.md)。

## 1. Poteto Pyramid · 倒金字塔（Code is Memory）

1. **类型与模块边界（底座）**：优先通过数据结构、Zod 契约与物理目录隔离让非法状态无法表达。
2. **静态扫描与机械门禁**：能静态证明的约束一律入 CI 门禁与反例单测，不靠自然语言文档提醒。
3. **运行时验证与可执行 Evals**：外部输入、跨进程与故障恢复写成可复跑测试；删除修复必须触发预期红灯（Code is Memory）。
4. **最薄自然语言入口**：仅保留意图、政策裁决与导航，高危变更由独立人工复核裁决。

## 2. 三通道动态分流（L0 / L1 / L2）

接单或范围变化时按 `L2 -> L1 -> L0` 顺序判定，命中高风险立即升舱：

| 通道 | 适用判据 | 必备工件与验收深度 |
| --- | --- | --- |
| **L0 · Fast Lane** | 零业务取舍、零外部契约变更、单次 `git revert` 60 秒无副作用回滚 | 直接复现、修复、跑全套必需门禁；PR 附基线、反例、对照与实跑结果，不建 `work/<slug>/`。 |
| **L1 · Prototype** | 体验或需求未验证、需对照交互方案 | 写 5 行假说（用户/卡点/变化/对照/阈值），隔离沙箱对比；禁提前写大 Spec、禁动持久化或迁移。 |
| **L2 · Spec & Evals** | 跨模块，触及权限/资金/认证/迁移/CI/冻结契约/生产主干，或存在业务取舍 | 维护 `work/<slug>/intent.md`（`<= 80L` 问题域，模板 [intent.md](../work/_templates/intent.md)）与 `spec.md`（前 40 行置 `## 0. Policy Conflicts & Areas of Concern`，零 `Status: BLOCKED`，模板 [spec.md](../work/_templates/spec.md)），走内外双循环独立复验。 |

## 3. 核心工程原则

- **Shift Left（问题左移）**：先锁精确基线提交、独占写路径与失败反例，再动手实现。
- **Verification-first（验证优先）**：区分 `PASS` / `FAIL` / `SKIP`；Mock 与替身必须如实标注，严禁冒充真实服务或真实设备。
- **Inner / Outer Loop（内外双循环）**：实现者完成自测与红绿证据（内循环）；L2 高危变更由独立非实现者复验与反例抽查（外循环），严禁同源出题自考。
- **Skill-based Orchestration**：重复检查封装为幂等命令，声明唯一写入者、资源占用与退出码。
- **Three Elemental Skills**：关键决策须同时答齐 `Design Principles`（不变量与门禁层）、`Project Goals`（用户可观察阈值）与 `Empirical Research`（基线、反例与实测证据）。

## 4. 严禁越界红线

- 严禁直推 `main`，必须使用隔离 worktree（`1 task = 1 branch = 1 PR`），冲突与共享配置走串行合入队列。
- 严禁拆单逃避升舱、篡改裁判测试断言、跳过必过门禁或在存在 `Status: BLOCKED` 时放行。
- 严禁将本机绝对路径、私密凭据、外部私有业务标识或硬编码日期定时炸弹带入公开仓。

## 5. PR 最小三通道回执模板

```md
- 主单 / BETS 指标 / Lane（L0/L1/L2）及判定依据
- 基线 `origin/main@<sha8>` / 独占写路径 / 一键回滚命令 `git revert -m 1 <merge_sha>`
- 内循环证据：必需门禁命令、实跑退出码、负例（删修必红）与对照结果
- 外循环证据（L2 必填）：独立复核人 / 复验发现 / 裁决（PASS / BLOCKED）
- 跳过项说明（无则填 None）：原因、补测条件与是否阻断
```
