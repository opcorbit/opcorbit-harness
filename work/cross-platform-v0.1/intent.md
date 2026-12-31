## 1. Why & Problem

- 触发场景与角色：OpcOrbit 团队所有者与协作成员需要在 `macOS`、`Windows`、`Desktop Web`、`H5 (PWA)`、`iOS` 与 `Android` 六类终端上获得一致的视觉语言、权限边界与决策审批体验。
- 当前障碍：实测代码库存在三套并行视觉变量与多前缀割裂；`wb30` 新工作台在 `390×844` 移动视口仍常驻 `64px` 桌面左栏并挤压输入框；Windows 缺原生打包、确认框与正式沙盒；旧 `apps/mobile` 为孤立 3-Tab 壳且缺 Android 交付；浏览器与原生鉴权、会话级撤权与功能中心权限尚需统一。
- 已知依据：基于《六端设计宪法 v0.2》（`@052ac958`）、真实代码 UI 审计（`@36a27912`）、功能中心 UI 验收单（`@22bdd43c`）及跨端蓝图两轮只读异构盲审（`R2@096c399b`）实证。

## 2. Outcome & Scope

- 预期结果：在不阻塞、不重开在途 Mac Gate 0 / Gate 1 主线的前提下，分三梯队（Wave 1 Mac+Web 防返工护栏 → Wave 2 Windows ∥ H5/PWA → Wave 3 iOS + Android 原生壳）落地六端一致产品体验与安全闭环。
- 可观察成功条件：
  - 六端共享单一浅白靛蓝视觉真源（浅/深双主题同源）与极简中文文案，零工程黑话与裸露 64 位哈希；
  - 移动三端在 `<768px` 切换为精确 `4` 底栏 + 悬浮搜索 + 2 列极简卡片 + Bottom Sheet，零横向裁切、热区 `>= 44pt`、输入框字号 `>= 16px`；
  - 审批依据硬锁、5 层权限交集、双通道鉴权、活跃态 `<= 1s` 会话撤权与平台能力诚实性在六端零降级。
- 范围：覆盖 `OpcOrbit Harness` 六端前端壳、共享契约与工具、Windows 桌面沙盒与打包、H5/PWA 边缘鉴权与草稿、以及经单切片样片实测锁定的 iOS/Android 原生壳。

## 3. Non-goals

- 不纳入外部商业业务端或微信小程序；不暂停、不重开 Mac `PR #22`（Gate 0 `D0`）或省略 Mac Gate 1 前置。
- 非桌面端（Desktop Web / H5 / iOS / Android）严禁提供伪本地 `.mcpb` 拖拽或运行本地插件子进程；不维护多套割裂的独立业务 UI。
- 不借跨端波次放开一期真实 BYOS 外部客户交付或真实生产外发。

## 4. Constraints

- 严格遵守 [`AGENTS.md`](../../AGENTS.md) 41+1 角色独占写路径、Role `I` 单写权、严禁 `packages/` 出现非 `plane1-*` 目录、零修改冻结 `W/core` 9 文件与 `0000..0005` 迁移、以及 `CLAUDE.md -> AGENTS.md` 软链约束。
- 严格遵守 `R4-01` 三方向隔离与桌面边界守卫（共享前端零 `isMac` / `navigator.platform` / `__TAURI__` / 反向导入 `apps/desktop/**`）。
- 严禁在公开仓提交本机绝对路径、凭据前缀或未验证虚报；具体系统接口与验收矩阵留给同目录 `spec.md`。

## 5. Three Elemental Skills

| Design Principles | Project Goals | Empirical Research |
| --- | --- | --- |
| 单源 Token、纯函数能力探测（缺失默认关闭）、双通道鉴权物理分流与 4 层倒金字塔门禁，根治跨端漂移与返工。 | 支撑 [`BETS.md`](../../BETS.md) 赌注 1（全栈 TS 与 RC8 零回归）与赌注 2（多端真实闭环），实现全量六端分梯队可实施。 | 实测 `3039`/`3000` 桌面与移动 DOM、三基线 F05 CSP 哈希及两轮 Codex 异构盲审（`R2@096c399b`）；所有 `XE01–XE12` 与 `FC-UX-01~09` 待实机实跑核验。 |
