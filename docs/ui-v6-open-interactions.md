# UI/UX V6 Open Interactions Closure Tracker (`docs/ui-v6-open-interactions.md`)

- **Source**: `review-v6-164/open.csv` intersected with `OpcOrbit-Harness-US164-v0.11-reviewed.csv` (`102` Mainnet US)
- **Baseline Counts (`102` Mainnet US)**: `50` V6 complete (`完整`) · **`36` open interaction closures (`部分 / 补交互`)** · `15` runtime-evidence pending (`待核 / 补证据`) · `1` non-UI verification index (`US-049`)
- **Out-of-Mainnet `open.csv` Remainder**: `40` non-mainnet stories in `open.csv` (`24` phased partial + `2` optional partial + `14` non-mainnet pending) remain explicitly out-of-batch.
- **F0 Gate Rule**: X-series UI owners (`X1–X11`) and `W`/`W2` MUST close each of the 36 missing interaction states below before exiting the corresponding batch (`F0` → `M4/M5`); static mockups NEVER substitute for verified interaction states.

## 1. The 36 Mainnet V6 Open Interactions (`部分 · 补交互`)

| # | US ID | Title | Batch | Lead | V6 Screen | V6 Entry | Missing Interaction / State to Close | Acceptance Refs | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `US-001` | 进入工作区 | `F0` | `X3` | `C01` | 今日 / 工作区 | 登录失败、无权和空项目的独立引导页 | `#04 F01 F02 SW09` | `open` |
| 2 | `US-002` | 找到待处理事项 | `F1` | `X4` | `D01 (+P000)` | 收件箱 / 待我处理 | 他人先处理时计数刷新及跳转动画 | `#07 F01 SW09` | `open` |
| 3 | `US-003` | 按范围搜索 | `F1` | `X4` | `D02` | 今日 / 日常工作 | 同名多对象、切换账号与最近搜索清除 | `#04 F02 SW09` | `open` |
| 4 | `US-004` | 切换工作方式 | `F0` | `X3` | `X01` | 管理 / 设备与接续 | 真实键盘、焦点序和弹窗返回位置 | `F01 AC1 AC2 SW09` | `open` |
| 5 | `US-005` | 确认当前身份能做什么 | `A1` | `P` | `B05` | 管理 / 角色与权限 | 仅复核角色的完整拒签与重新申请页 | `#04 #06 F03 SW07` | `open` |
| 6 | `US-006` | 添加可选模板 | `F2` | `T` | `C01` | 主助手 / Bot 会话 | 模板启用资格不足后的自助恢复 | `BOT-1 #05` | `open` |
| 7 | `US-007` | 同模板分别使用 | `F2` | `T` | `C14` | 主助手 / Bot 会话 | 两实例变更格式前后对照 | `BOT-1 BOT-4 #05 SW11` | `open` |
| 8 | `US-009` | 用自然语言建 Bot | `F2` | `T` | `C15` | 主助手 / Bot 会话 | 五题实稿、配置调用与工作调用的分账 | `BOT-2 #05 F03` | `open` |
| 9 | `US-010` | 配置工具边界 | `A2` | `P` | `C14` | 主助手 / Bot 会话 | 逐个工具的注册与无权限解释 | `BOT-4 #04 #05 SW11` | `open` |
| 10 | `US-011` | 复制并改版 | `F2` | `T` | `C14` | 主助手 / Bot 会话 | 复制后重新选项目、设置差异与旧版回查 | `BOT-1 BOT-4 #05 SW07` | `open` |
| 11 | `US-012` | 暂停与恢复 | `F2` | `T` | `C14` | 主助手 / Bot 会话 | 暂停与迟到费用同时发生时的恢复表单 | `BOT-4 #05 #07 SW03 SW07` | `open` |
| 12 | `US-016` | 新对话与切换 Bot | `A3a` | `Y` | `C12` | 主助手 / Bot 会话 | 切换窗口后的迟到消息归属提示 | `BOT-4 #04 SW11 SW13` | `open` |
| 13 | `US-018` | 查看答案的依据 | `A3b` | `D3` | `C05` | 主助手 / Bot 会话 | 引用过期时的段落替换与位置恢复 | `#01 #04 #11 SW07` | `open` |
| 14 | `US-020` | 保存首选路径 | `F2` | `X8` | `C16` | 主助手 / Bot 会话 | 保存偏好后首次新建与旧任务并看 | `#10 F03 SW08` | `open` |
| 15 | `US-025` | 换路径或处理超限 | `F2` | `K2` | `C17` | 主助手 / Bot 会话 | 同步超限与多个工具竞争的逐步回执 | `#08 #09 #10 #13 SW04 SW08` | `open` |
| 16 | `US-026` | 从商机发起查证 | `A3b` | `D3` | `B01` | 工作项 / 业务交付 | 既有未结动作与无权分流的具体界面 | `#01 #02 #12 SW07` | `open` |
| 17 | `US-030` | 避免向客户虚构设备能力 | `A3b` | `D3` | `B15` | 工作项 / 业务交付 | 收货与性能补件列表的责任分派 | `#03 #04` | `open` |
| 18 | `US-031` | 拒绝跨商机取数 | `A1` | `P` | `B15` | 工作项 / 业务交付 | 工具查询、缓存、导出目录的隔离证据 | `#04 #10 SW07` | `open` |
| 19 | `US-032` | 中途人工接手 | `A3b` | `B1` | `B04` | 工作项 / 业务交付 | 重启前后旧授权及手工接手记录对照 | `#07 #08 SW03 SW05` | `open` |
| 20 | `US-034` | 独立生成内部单页 | `A3b` | `D4` | `B07 (+B18)` | 工作项 / 业务交付 | 结构校验不通过时逐字段拒绝详情 | `#01 #06 #10 #11 SW07` | `open` |
| 21 | `US-038` | 批准后换证或撤销 | `A3b` | `L` | `B13` | 工作项 / 业务交付 | B 反向失效的独立整套图及离线副本处置凭证 | `#04 #06 #11 SW07` | `open` |
| 22 | `US-039` | 来源恢复后重新交付 | `A3b` | `L` | `B14` | 工作项 / 业务交付 | A3 完成全链再签后的独立版本回执 | `#06 #11 #12 SW07` | `open` |
| 23 | `US-055` | 在同一路径选多个模型 | `A3a` | `X6` | `C06` | 主助手 / Bot 会话 | 模型搜索无结果、能力缺失与取消还原 | `F03 #09 #13 SW08` | `open` |
| 24 | `US-057` | 切换订阅、API 或内网 | `A2` | `P` | `C16` | 主助手 / Bot 会话 | 受限资料跨路径时逐条拦截及去向对照 | `#10 #13 #14 #16 #17 SW08 SW11` | `open` |
| 25 | `US-058` | 控制本轮上下文 | `A3a` | `Y` | `C06` | 主助手 / Bot 会话 | 长上下文的可视裁剪和引用失权处理 | `BOT-4 #04 #11 SW07 SW08` | `open` |
| 26 | `US-060` | 看懂 Bot 在做什么 | `A3a` | `X6` | `C17` | 主助手 / Bot 会话 | 工具返回结构及流中断后的进度还原 | `#01 #07 F02 SW09` | `open` |
| 27 | `US-062` | 换模型重新回答 | `A3a` | `Y` | `C18` | 主助手 / Bot 会话 | 两次完成回答间的版本切换与计费回看 | `BOT-3 #06 #12 SW08` | `open` |
| 28 | `US-065` | 查看整段对话消耗 | `F3` | `K2` | `C09` | 用量 / 运行回执 | 多币种、失败、停止和重答混合账单 | `#08 #12 #13 SW08` | `open` |
| 29 | `US-066` | 按 Bot 和模型查看趋势 | `F3` | `X10` | `C19` | 用量 / 运行回执 | 周期筛选、多维趋势与组织无权状态 | `#04 #13 F02 SW08 SW09` | `open` |
| 30 | `US-067` | 区分订阅、API 与本地算力 | `F3` | `K2` | `C19` | 用量 / 运行回执 | 真实额度来源、未知及更新时间样例 | `#13 #14 #16 #17 SW08 SW11` | `open` |
| 31 | `US-068` | 失败与迟到费用对账 | `F3` | `K2` | `S23 (+P156)` | 用量 / 运行回执 | 迟到费用在各级筛选条件下的同步差异 | `#08 #12 #13 F02 SW04 SW05 SW08` | `open` |
| 32 | `US-070` | 今天先处理什么 | `F1` | `X4` | `D01 (+P000)` | 今日 / 工作区 | 长期待办与多 Bot 批量筛选 | `US-002 US-005 SW09` | `open` |
| 33 | `US-071` | 把对话转为工作项 | `A3` | `Y` | `D03` | 工作项 / 复核与交付 | 重复建单定位与不可见引用剔除 | `US-050 US-051 SW09` | `open` |
| 34 | `US-072` | 跨天纠偏与结案 | `A3` | `O` | `D03` | 工作项 / 复核与交付 | 跨日责任人切换与取消后回查 | `US-052 US-053 SW03 SW09` | `open` |
| 35 | `US-073` | 长会话快速恢复 | `A3` | `Y` | `D04` | 主助手 / 我的 Bot | 长历史检索命中与原文定位 | `US-015 US-042 SW09 SW10 SW13` | `open` |
| 36 | `US-111` | 自建 Bot 接手通用工作，不能绕过业务审批 | `F2` | `T` | `C12` | 主助手 / Bot 会话 | 公开培训提纲首轮、修订和重开专属画面 | `US-008 US-010 US-031 US-033 US-050 US-058 BOT-4 SW07` | `open` |

## 2. Mainnet Runtime-Evidence Pending Items (`15` · `待核 / 补证据`)

These 15 mainnet US require live channel, device, file-save, or isolated-restore runtime evidence rather than static design additions:

| # | US ID | Title | Batch | Lead | Screen | Evidence Required |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `US-021` | 企业密钥执行 | `K0` | `K1` | `C17` | 获准企业账户、真实模型与工具回执 |
| 2 | `US-022` | 用 agy 订阅 | `A2` | `G` | `C16` | 官方订阅主体、隔离和可核额度 |
| 3 | `US-023` | 用 Codex 订阅 | `A2` | `C` | `C16` | 原生登录可信来源、禁止误走 API 以及两次独立委托 |
| 4 | `US-024` | 走 N1X 内网 | `A2` | `V` | `C16` | N1X 性能、冷启动与断公网工具往返 |
| 5 | `US-037` | 下载、保存、重开 | `A3b` | `F` | `B10` | 浏览器与两种原生端的实际保存和文件重开 |
| 6 | `US-040` | 仅用 Mac 完成 | `D5` | `W` | `X01` | Mac 中文输入与浏览器、Tauri 保存分别取证 |
| 7 | `US-041` | 仅用 iPhone 完成 | `D5` | `W2` | `X01` | 真机键盘与安全区、拒权、文件保存和独立重开 |
| 8 | `US-045` | 设备丢失或撤权 | `T5` | `P` | `X05` | 冷启动、后台快照、深链及通知撤权实证 |
| 9 | `US-047` | Mac 休眠或服务中断 | `C5` | `J` | `X07` | 关窗口、唯一主机休眠和独立服务的实际可达性 |
| 10 | `US-048` | 恢复历史与权限 | `T4` | `H` | `X08` | 隔离还原、撤权清单、差异与恢复耗时 |
| 11 | `US-063` | 核对实际模型 | `F3` | `K2` | `C17` | 真实模型版本是否能由客户端返回 |
| 12 | `US-103` | 几个 Bot 共用预算，不能一起超支 | `F3` | `K2` | `S08` | 总预占原子占用与费率上限必须可证 |
| 13 | `US-104` | 为不同分支选模型，保密资料留内网 | `A2` | `P` | `S07` | 四路获准范围、内网出站隔离与工具实证 |
| 14 | `US-106` | 主助手中断后回到原看板 | `T4` | `H` | `S25` | 协调者中断后旧租约失效和回执唯一性 |
| 15 | `US-134` | 先看哪个工具真能接这项工作 | `R2` | `S` | `G134` | 官方客户端身份、回传、原生入口和出站能力 |

## 3. Shared Entry Point Audit (`P001–P005`)

Per `v0.11` Section 3, `X3`, `W`, and `W2` jointly verify the 5 shared navigation entry screens (`P000` Inbox, `P001` Work Items, `P002` Primary Assistant, `P003` Automation Preview, `P004` Usage & Billing, `P005` Today Workbench) across `F0`, `M4`, and `M5` for keyboard navigation, focus restoration, revocation clearing, and back-navigation integrity.
