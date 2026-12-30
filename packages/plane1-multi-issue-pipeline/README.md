# Plane 1 多 Issue 批量处理流水线

服务入口为 `createMipPipelineService(deps)`。HTTP 和浏览器代码只需从 `@opcorbit/plane1-multi-issue-pipeline/client-types` 导入 DTO 类型。它们不引用本地运行时。

1. `runTriage` 生成状态为 `proposed` 的分诊提案。应用操作要求 `triage_apply` 回执绑定 `proposalId` 和 `proposalSha256`。成功应用后返回 `applied`，再次签发回执也不能重复写入。`GhIssueAdapter` 从正文路径清单和行内代码读取路径，关联的开放 PR 分页不完整时拒绝生成快照。缺少路径归入黄区。
2. `buildPlan` 生成冲突域、隔离队列和拓扑波次。含黄区单元的计划要求 `plan_yellow_gate` 回执绑定 `planId` 和 `planSha256`，收到有效回执后才占用执行资源。依赖关系控制派发顺序，依赖不可派发 Issue 的下游出现在 `blockedIssues`。单元分支从该 run 启动时的 `main` 建立。
3. `startExecution` 返回轮询快照。宿主提供受信任的 argv 命令、配额读取、待审 WIP 计数及候选发布。发布函数成功返回时须能在 WIP 计数中读到该候选。GitHub 发布适配器使用 `GhPrService`，分支发布由宿主显式提供。WIP 或配额回落后自动继续派发。工作进程使用独立 worktree、端口槽和临时目录，默认运行上限为 30 分钟，可通过 `workerTimeoutMs` 覆盖。退出时先清扫残留进程再释放槽位。候选保护检查按大小写折叠比较路径，并拒绝改动中的符号链接。
4. `enqueueMergeCandidate` 接受通过 M3 的 `repoSlug`、`branchName`、`runId`、`unitId`。候选提交由服务从执行状态解析。宿主配置全部验收门禁。M4 在临时 worktree 重跑 rebase、门禁和保护路径检查，随后写入证据。审批 `merge_queue_execute` 必须绑定 `queueItemId` 与 `proofDigestSha256`。正式合入只推进本地协调仓的 `refs/heads/main`，用 Git 引用比较交换防止改变审批基准。协调仓可使用裸仓，或在分离 HEAD 的检出里运行。执行期间 `main` 须保持未检出。
5. 宿主从受保护配置传入 HMAC 密钥及 `FileBackedConsumedNonceStore`。回执最长 60 秒，nonce 文件和会话围栏可跨进程重启保留。运行和队列快照、单活租约在当前服务进程内管理。将同一仓的执行入口接到同一个服务进程。门禁日志、检查结果和当前调用的证明卡写入 `evidenceDirectory`。其中记录的日志路径相对该目录。

`client-types.ts` 的 DTO 不接收任意可执行指令。配额采集器应持续把真实读数写入传给 M3 的 `QuotaVelocityGuard`，仓路径和运行命令由受信任宿主解析。Git worktree 隔离分支、工作目录和临时资源。若宿主需要 OS 沙箱或远端发布，应沿用宿主已授权的执行与发布能力。

## 本地验证

以 Node 24、仓库锁定的 pnpm 版本和 Git 运行。在基线上先用 `pnpm install --frozen-lockfile --ignore-scripts` 安装现有工具链，再应用增量补丁。新包复用根目录中的 TypeScript 和 Vitest，可在锁文件尚未登记该包时运行。

```sh
pnpm --dir packages/plane1-multi-issue-pipeline run typecheck
pnpm --dir packages/plane1-multi-issue-pipeline test --reporter=verbose
pnpm run verify:commercial-isolation
```

A1–A4 在临时裸仓中使用真实 Git 和 TypeScript，候选待审状态由本地记录器维护。设置 `MIP_EVIDENCE_DIR` 可保留每项验收的门禁输出、rebase 日志、结果和探针记录。
