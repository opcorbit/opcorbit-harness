# OOH-WB1230-W 独立浏览器验收

本目录新增 W 的 15 个 ID 入口、隔离 Playwright 配置和证据工具。样本与接线见 [api.md](api.md)。

## 运行

在候选仓根使用 Node 24、pnpm 10.33.3 和仓库锁定 Playwright 版本。先由候选方准备隔离、无真实外发和实际计费的合成环境。下列命令仅用于本地验收。

```bash
pnpm exec playwright test --config tests/e2e/web/wb30/playwright.config.ts --list

WB30_OFFLINE_SYNTHETIC=1 WB30_TARGETS=/path/to/candidate-targets.json \
  WB30_OUTPUT_DIR=/path/to/candidate-evidence \
  pnpm exec playwright test --config tests/e2e/web/wb30/playwright.config.ts

WB30_OFFLINE_SYNTHETIC=1 WB30_TARGETS=/path/to/candidate-targets.json \
  WB30_OUTPUT_DIR=/path/to/candidate-evidence-C04 \
  pnpm exec playwright test --config tests/e2e/web/wb30/playwright.config.ts --grep C04
```

缺目标配置时，命令以非零退出，并逐 ID 附上 BLOCKED 状态。缺具体子场景时记录该子场景，继续同 ID 的其余独立样本。测试报告在 `WB30_OUTPUT_DIR/report.json`，产物在 `artifacts/`。每个 ID 的测试目录通过 ID、子场景和操作命名截图，并记录可用的业务观测值、请求方法/路径/状态、失败检查点。预期原型子场景只验能力提示和零副作用，完整样本仍需独立通过。

## 视觉逐区复核

同一 Chromium 版本、同一 1440×900 浅色窗口、同一语言/时区、同名合成样本分别运行新旧候选。旧候选使用独立配置和结果目录。比较同一 ID 的截图，旧版入口或控件缺失时保留其失败截图与日志。包内参考 PNG 仅作视觉基线。桌面几何断言验证栏宽与主区共存；插画、内容疏密、可读性及同区视觉差异由逐区复核记录。比对结论和功能结论分别记录。

| ID | 参考 PNG | 优先复核区 |
|---|---|---|
| H01 | `home-overview-v1.png` | 64/240 导航、插画问候、决定卡、日程、继续工作、底部输入 |
| H02 | `home-decision-v1.png` | 保留主区、408 决策栏、原话、证据、选择区、提交边界 |
| C01 | `01-new.png` | 中心空态、三条建议、导航与收件人/空间/模型 |
| C02 | `02-chat.png` | 消息方向、两个附件、引用编号、操作组、可预览成果 |
| C03 | `03-source.png` | 主区首轮仍可见、事实/判断/缺口、选区、追问 |
| C04 | `04-running.png` | 运行摘要、三个详情页签、步骤、耗时、范围、停止 |
| C05 | `05-plan.png` | 项目选择、三项预览、带入内容、创建数量、草稿提示 |
| B06 | `06-bots.png` | 状态页签、搜索、卡片网格、模板入口 |
| B07 | `07-create.png` | 模态遮罩、三入口、草稿与计量说明、取消 |
| B08 | `08-overview.png` | 身份和五页签、历史/常用工作、范围/当前工作 |
| B09 | `09-edit.png` | 左侧表单、右侧试聊、草稿、版本与保存 |
| B10 | `10-access.png` | 技能、工具三态、可用位置、变更记录 |
| B11 | `11-model.png` | 模型、连接、预算、归属、已知用量和已核/待核 |
| B12 | `12-knowledge.png` | 知识与工作习惯、确认状态、项目适用范围 |
| C13 | `13-context.png` | 当前对话、选区、可移除知识、排除项、下一轮应用 |
