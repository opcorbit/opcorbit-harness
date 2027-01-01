# 受控工具 IPC v1 与 Darwin Seatbelt · PR-2a

## 0. Policy Conflicts & Areas of Concern

None。实现者对照 [AGENTS](../../AGENTS.md)、[Engineering OS](../../docs/engineering-os.md) 和 [意图](intent.md) 核查了商业隔离、共享写集、撤权和真实证据要求。本片只扩展 worker 内任务，保留现行执行器帧契约与全部旧探针。Linux 两种机制及契约增量交 PR-2b，正式对话清理 D01 回显交 Wave 2。

协调方批准 PR #71 在原有 6 个文件内修改，3 个生产文件合计净增上限为 420 行。`controlled-tool.ts` 定义收发协议和子进程入口，`sandbox-runner.ts` 负责接入管道、撤权和退出握手，两者必须同时交付。单独提交协议会留下未使用的导出，触发代码卫生检查。单独提交运行器则缺少协议实现。共享的旧任务入口保留在 `legacyStart()`。

按合并基点 `2dbd1b8` 执行 `git diff --numstat 2dbd1b8 HEAD -- src app contracts`，生产代码净增 **418 行**。

| 生产文件 | 新增 | 删除 | 净增 |
| --- | ---: | ---: | ---: |
| `src/worker/controlled-tool.ts` | 339 | 0 | 339 |
| `src/worker/ipc-host.ts` | 7 | 4 | 3 |
| `src/worker/sandbox-runner.ts` | 315 | 239 | 76 |
| 合计 | 661 | 243 | 418 |

## 1. System Boundaries & State

受信宿主持有当前租户、人员、会话、目标、证据版本、已消费票据和 C01 共享内存。上游负责只提供同域已提交回执，排除本轮、说明性零调用和被排除的重跑。工具按回执 ID 去重。本片不证明模型来源、外部实时数据或业务提交。

一次调度消耗一张票。校验与派发失败均不得重试。宿主读取真实健康位、心跳、精确分区与租户通配撤权，发送前、运行中、回包后及退出清理后均复核。撤权、取消、超时、控制中断或无效帧锁定失败，发撤权并在 150 ms 后对仍存活的进程发送 SIGKILL，等待退出和目录清理。单路摘要防止错配，信任根为受信宿主、固定入口、隔离策略和私有管道。

宿主固定授权时的租户与商机公开版本 `expectedTenantEpoch`、`expectedOpportunityEpoch`，分别转换为从零起算的 C01 分区值。版本必须是正整数，无商机时商机版本必须为 `null`。票据的 `controlEpoch` 必须等于两者的最大值。准入时，每个预期分区值必须与对应的实时值相等。实时值较高时按原有撤权错误拒绝，较低时在启动子进程前明确拒绝超前版本。即使分区随后追上预期版本，已拒绝的票据也不得重试。任一分区推进都使旧授权失效，即使最大值不变。

## 2. Contracts & Edge Cases

- 仅允许报价行乘法、商机匹配、同会话证据计数、按 SKU 取价和比较库存、按键查表。原始参数先严格解析和核验签票摘要，查询投影只取 id 与 limit，默认 10。无匹配明确返回缺失。快照至多 32 行，证据行至多 64 个摘要，省略整行或值时标记 truncated。
- UTF-8 JSON 按对象键的字典序编码，数组保持顺序，每帧以一个 LF 结束。fd5 先写三帧原始字节的 SHA-256 小写十六进制及 LF，写端结束后 fd0 依次写 start、invoke_ticket、task_payload。单帧上限 1 MiB，任务帧至多 96 KiB，总计至多 128 KiB。输入摘要只覆盖 payload。
- fd1 只接收 task_output、finished 和 EOF，总计至多 8 KiB。输出摘要覆盖含 nonce、绑定信息与结果的完整 payload。宿主在 EOF 后发送最终心跳，核对运行 ID、控制版本和发送时间戳后关闭 fd3。子进程应答普通心跳后继续等待，只有完成输出、应答后续心跳且收到 fd3 EOF 才正常退出。宿主只接受恰好执行一次、无信号且正常退出的结果。
- Darwin 以实际策略文本摘要绑定只读入口与独占目录。非 root 默认报告 PENDING_SUDO，显式要求降权且无法切换时拒绝。Linux、Windows 的受控入口先于旧任务准备拒绝。

## 3. Executable Evals & Verification

执行 `pnpm exec vitest run tests/unit/conversations/controlled-tool-ipc.test.ts`，预期退出码 0。Darwin 实机为本片正例环境。跨平台拒绝分支只证明分派，模型和远端服务未调用。

| Eval | Code 阅卷与对照 | 实现方 | 独立复验 |
| --- | --- | --- | --- |
| I01 | 两组单价、库存 4 与 2、跨域、去重和截断 | Darwin PASS | NOT RUN |
| I02 | 逐字段替换并重算数据摘要，要求零输出且票据不可重试 | Darwin PASS | NOT RUN |
| I03 | 普通心跳与最终心跳相邻仍返回 3897 分，错序、重键、伪完成、断管、迟到、非零退出或信号均拒绝 | Darwin PASS | NOT RUN |
| I04 | 拒代理、访问器、继承的任务类型、闭包和命令，四种旧任务行为保留，撤权时写管道关闭仍返回撤权回执 | Darwin PASS | NOT RUN |
| I05 | 三帧超过 65536 字节，拆块后仍在时限内返回 16，破坏尾部必拒绝 | Darwin PASS | NOT RUN |
| I06 | 黄金键序、摘要、深度 16 与 17，匹配授权下的非法编码和帧均拒绝。两路同时改为 4 件，子进程算出 5196 分，宿主按原票拒绝 | Darwin PASS | NOT RUN |
| O05 | 实际 Seatbelt、相对临时目录与清理、两种撤权顺序、预期公开版本 (2, 2) 对实时分区值 (0, 0) 和 (1, 0) 均拒绝启动、两种显式降权入口、故障关闭和暂停子进程后强杀回收 | Darwin 非 root PASS | NOT RUN |

## 4. Review & Rollback

类型和商业隔离门先约束入口。协议故障与真实设备断言保留在测试中。内循环命令、基线、提交与结果见 PR 回执，独立复核人按相同输入复验并抽查移除校验时的失败。Model 评审不承担运行证明，Human 终审检查真实边界、独立复核与 CI。未合入时停止本片及依赖片，合入后先逆序撤回下游，再在回滚分支对本片落地提交执行 `git revert -m 1 <merge_sha>`，单父提交省略 `-m 1`，复跑 G01 与商业隔离门。
