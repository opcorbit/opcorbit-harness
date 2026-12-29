## 0. Policy Conflicts & Areas of Concern

> [!CAUTION]
> 先裁决再实施。任何未裁决、来源缺失或状态不明的条目都阻断实施。
> 状态锁语法为 `Status: BLOCKED | RESOLVED`，每条须单独填写一个值。只有 Role `I` 或其明确授权的裁决人记录选项、理由和裁决引用后，才可写 `RESOLVED`。无冲突时，记录 `None`、检查过的规则及检查人，删除示例卡。

### C01 <冲突或待裁决风险>

Status: BLOCKED

- 规则来源：`<规则路径 A.md#章节>` 与 `<规则路径 B.md#章节>`，分别摘述要求。
- 影响：<受影响的用户、边界与验收项。>
- A：<选项、代价与风险。>
- B：<选项、代价与风险。>
- 裁决：<选项 A/B、依据、裁决人、可复核引用、适用范围与重新打开的触发条件。>

## 1. System Boundaries & State

- 意图与范围：<链接同目录 `intent.md`，列出涉及的参与方、系统边界及明确排除项。>
- 状态：<初始、终态、各转换事件及权限。说明数据由谁拥有、如何隔离、何时丢弃或留存。>
- 失败处理：<缺证据、权限缺失或状态不明时阻断什么，下一步由谁处理。>

## 2. Contracts & Edge Cases

- 契约：<每项写明输入、前置条件、可观察输出、拒绝与副作用。>
- 边界用例：<覆盖空值、过期、重复提交和越界请求，标明状态保留、重试与清理行为。>
- 升舱或交接：<触发条件、证据、接手人和交接后仍不可执行的操作。>

## 3. Executable Evals & Verification

每条断言给出输入或夹具、正常对照与反例、命令或操作步骤、阈值与证据。自动执行项记录期望退出码。Code / Model / Human 独立列明。Model 写清量表与阈值，Human 写清角色与观察口径。未执行记 `NOT RUN`。实现方自测与独立方复验分别记录执行者、版本、结果和证据。环境逐项标注 Real（真）或 Mock（替身），混合场景标明哪一层用了替身。

| Eval ID | 阅卷官 | 环境 | 输入、步骤与期望 | 实现方自测 | 独立方复验 |
| --- | --- | --- | --- | --- | --- |
| E01 | Code | <Real 或 Mock，注明范围> | <可重复运行的步骤、阈值与输出> | NOT RUN | NOT RUN |
| E02 | Model | <Real 或 Mock，注明范围> | <固定输入、评判量表、阈值与结果> | NOT RUN | NOT RUN |
| E03 | Human | <Real 或 Mock，注明范围> | <相同场景、观察任务及证据> | NOT RUN | NOT RUN |

## 4. Seven Principles Alignment

| 原则 | 具体做法与证据或 Eval ID |
| --- | --- |
| Poteto Pyramid | <状态与边界约束落在哪一层，哪些由静态检查、运行时断言或人工裁决阻断。> |
| Code is Memory | <可复现的触发、应答与恢复断言，附命令、证据位置与维护者。> |
| Shift Left | <实现前解决的冲突、负例或越界风险。> |
| Verification-first | <先定义的断言、阅卷官、阈值与环境。> |
| Inner / Outer Loop | <实现方自测与独立方复验证据，以及失败回流方式。> |
| Skill-based Orchestration | <分配给哪些角色或技能，各自接手所需输入与完成条件。> |
| Three Elemental Skills | <回链意图的 Design Principles、Project Goals、Empirical Research 及所验证的假设。> |
