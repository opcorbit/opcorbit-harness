# Codex、Gemini 与 Claude｜开源交叉评审与本地回执核验

SME AI Enablement　·　2026-12-26 查阅　·　[架构评审稿](ORCA-HARNESS-ARCHITECTURE.review.md)　·　[Orca 与三仓](ORCA-HARNESS.evidence.md)

> **TL;DR**　有开源项目能让三家看到彼此的方案。最值得读的是 peer-consult 的分阶段存储、epicsagas 的排除自评、Intellimetrics 的分歧处理。按本项目“每人读另外两份、逐条答辩、三方各修订、主持人按证据裁决”的要求，现有 Council 的历史回执更贴近。保留为可选研究工具，无需替换或嵌入默认业务流程。

## 1　怎么判断有没有交叉

查阅范围包括官方仓、固定提交下的许可、实际调度代码、配置或 Skill 协议。以 Claude、Codex、Gemini 或 agy 结合 council、peer review、cross-critique、revision、rebuttal、judge 检索，选取下列机制不同且有明确许可的七个公开样本，并列两个反例和本地对照。没有安装或调用。这里的“能”限于代码存在或协议明确要求，**无法证明今天用指定订阅可成功跑通**。没有据样本推断全网不存在其他实现。

| 强度 | 至少要看到什么 | 容易误判的地方 |
|---|---|---|
| 可选 | 一个入口可选不同代理或模型 | A 切到 B，仍可能只有一个回答 |
| 独立并行 | 同一版材料的多个独立回复，之后有人汇总 | 仅主持人能读全套，评委没读过同伴意见 |
| 交叉 | 下一轮能定位谁读到哪些意见。区分读原案、看摘要、审合并稿和跨家族抽查 | 复审同一草稿只覆盖合并后保留的争议 |
| 完整闭环 | 三份独立稿，六条不同作者之间的定向评议，六条反向回应，三份各自修订，最后有证据处置与保留异议 | 一位主席改稿、三方投票或重复请求，都不能单独证明整个链条。模型结论没有企业签批效力 |

### 读一眼就能判断的对照

| 样本 | 首轮 | 下一轮读到什么 | 作者再回应、谁收口 | 三家场景的工作量估算 |
|---|---|---|---|---|
| team-attention | 成员并行，默认排除主持席 | 主持人读成员答案 | 主持人综合 | 常见 2 个外部成员＋主持人 |
| yogirk | 可用成员独立 | thorough 模式读匿名全稿，含自身 | 主持人综合，未见逐人答辩轮 | 3 或 6 次调度＋主持人 |
| peer-consult | 三席独立 | 各评全部匿名稿，含自身 | 主席作技术裁决并存计划 | 3＋3＋1，未计执行 |
| epicsagas | 指定三席时独立 | 每人只看另外两稿并排序 | 当前宿主综合 | 3＋3＋宿主 |
| Intellimetrics | 并行意见 | 开启审议且存在分歧时读同伴摘录，可改判断 | 可选主席另写综合 | 首轮 3，默认轮数上限下再加至多 3，另可加 1 |
| AltimateAI | 主持人及外部成员独立 | 模型读主持人的合并稿 | 最多两轮要求修改，未决交人 | Claude 主持加两外席时，2＋每轮 2 个外席调用，另计主持工作 |
| DeployHQ | 多席独立提发现 | 其他模型家族复核选定发现 | 一位裁判整理严重度与证据 | 按实际席数、复核批次和裁判计，无固定 9 次 |
| 自有 Council | 三席独立 | 每席读另两稿，再读对自己的两条质疑 | 三份修订，独立主持报告 | 历史实见 9 份任务回执＋主持报告 |

以上以三席齐备、每阶段每席一次为简化口径。CLI 一次启动可能多次请求模型，计数不等于供应商账单行。工具调用、探测、补跑、推理档、上下文和人工查证另计。

## 2　逐项取证

### 2.1　最适合借用运行记录设计

**[arjunthilak05/peer-consult](https://github.com/arjunthilak05/peer-consult/tree/8da9064d075f55ce9c4f6eb59f65e920bb282264) · `8da9064d0` · [MIT](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/LICENSE)**　【调度源码】适用技术方案、架构、变更审查和实验计划。

- [配置](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/config.py#L15-L64)为 Claude、Codex、agy，默认主席 Claude、法定席数 3，样本模型分别为 claude-fable-5-1、gpt-6-astra、gemini-4-argon。三个适配器见 [Codex](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/providers.py#L128-L146)、[Claude](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/providers.py#L251-L268)、[agy](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/providers.py#L455-L469)。这是 Claude Code 与 Google 客户端各自执行的组合，与本地两席共用 agy 不同。
- [调度](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/council.py#L638-L755)第一轮并发生成提案，第二轮把所有成功提案组成同一匿名包并发发回。按[协议](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/council.py#L83-L136)评三份，包含自己的稿。[第三轮](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/council.py#L764-L824)只有主席收到原案和互评，产生综合计划。[结构](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/schemas.py#L118-L152)定义对照意见和证据表。未据提示词认定每次必有六条非自评，更没有三位作者逐条答辩的专门轮次。
- [SQLite 状态](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/state.py#L31-L97)区分运行、阶段输出、事件。[续办](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/council.py#L1257-L1291)和[计划授权](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/state.py#L211-L246)值得借鉴。业务稿应止于建议，不继承代码写入、分支与修复流程。其 [agy 返回模型处理](https://github.com/arjunthilak05/peer-consult/blob/8da9064d075f55ce9c4f6eb59f65e920bb282264/peer_consult/providers.py#L516-L527)对启动回显持保留态度。

### 2.2　适合对照匿名互评的两种实现

**[epicsagas/council](https://github.com/epicsagas/council/tree/75cbab9d4c813071b63644f408d72056f398f186) · `75cbab9d4` · [Apache-2.0](https://github.com/epicsagas/council/blob/75cbab9d4c813071b63644f408d72056f398f186/LICENSE)**　【Skill 协议】适用架构选择、通用问题、文字稿。[三家入口与默认第四席](https://github.com/epicsagas/council/blob/75cbab9d4c813071b63644f408d72056f398f186/skills/council/SKILL.md#L12-L25)含 claude、codex、agy 和 Grok。可指定席位，agy 的示例没锁定 Gemini 模型。[第二轮去自评](https://github.com/epicsagas/council/blob/75cbab9d4c813071b63644f408d72056f398f186/skills/council/SKILL.md#L63-L90)的匿名包最接近本项目需要。[主持与降级逻辑](https://github.com/epicsagas/council/blob/75cbab9d4c813071b63644f408d72056f398f186/skills/council/SKILL.md#L92-L117)由当前会话综合，可少席继续。按模型保存 Markdown 有助复查，但缺三席强制、账费阻断及独立回应轮。只参考提示设计。

**[yogirk/agent-council](https://github.com/yogirk/agent-council/tree/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2) · `f6d1e1ad9` · [MIT](https://github.com/yogirk/agent-council/blob/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2/LICENSE)**　【调度源码＋Skill】适用技术选型、设计和代码意见。[适配器](https://github.com/yogirk/agent-council/blob/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2/src/adapters.ts#L294-L406)走 claude -p、codex exec 和原生 gemini。[模式开关](https://github.com/yogirk/agent-council/blob/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2/src/council.ts#L816-L828)默认 fast，启用 `--with-review` 进入 thorough。[参评和门槛](https://github.com/yogirk/agent-council/blob/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2/src/council.ts#L1049-L1057)允许两席，[二轮](https://github.com/yogirk/agent-council/blob/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2/src/council.ts#L1113-L1133)向成员发送[同一个匿名意见包](https://github.com/yogirk/agent-council/blob/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2/src/council.ts#L279-L306)，[要求逐稿打分和排序](https://github.com/yogirk/agent-council/blob/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2/src/prompts.ts#L38-L67)。[宿主综合](https://github.com/yogirk/agent-council/blob/f6d1e1ad9c6597c03e7922f2bae41c73b7b760b2/skills/claude-code/SKILL.md#L45-L72)另存。适合比较“开互评是否有用”，个人 Gemini 路径有时效约束，见第 4 节。

### 2.3　读到同伴意见、合并稿和局部反驳的区别

**[Intellimetrics/llm-council](https://github.com/Intellimetrics/llm-council/tree/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd) · `2e90279ca` · [MIT](https://github.com/Intellimetrics/llm-council/blob/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd/LICENSE)**　【调度源码】适用 diff、带上下文的技术问题和有分歧的方案。[路由](https://github.com/Intellimetrics/llm-council/blob/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd/README.md#L282-L290)有 tri-cli、托管等模式。[Claude](https://github.com/Intellimetrics/llm-council/blob/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd/llm_council/defaults.py#L163-L175)、[Codex](https://github.com/Intellimetrics/llm-council/blob/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd/llm_council/defaults.py#L268-L279)与 [agy](https://github.com/Intellimetrics/llm-council/blob/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd/llm_council/defaults.py#L409-L460)可共存，agy 的默认 model 为 None，不能据二进制名判断三家到齐。[条件循环](https://github.com/Intellimetrics/llm-council/blob/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd/llm_council/orchestrator.py#L1027-L1095)检查分歧、时间和轮数，排除失败者。[审议提示](https://github.com/Intellimetrics/llm-council/blob/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd/llm_council/deliberation.py#L248-L309)使用任务和同伴摘录，可能截断，不重复原始代码。可修改立场，[主席综合另选](https://github.com/Intellimetrics/llm-council/blob/2e90279ca6cd7383bb4f3bfa05c60b5ded585bbd/llm_council/orchestrator.py#L1295-L1378)。启发是将争议留给下一轮。缺口是自动路由或少席继续与固定阵容不相容。

**[AltimateAI/claude-consensus](https://github.com/AltimateAI/claude-consensus/tree/dde9164e495998c08b7264aa264d81e64b10fa24) · `dde9164e4` · [MIT](https://github.com/AltimateAI/claude-consensus/blob/dde9164e495998c08b7264aa264d81e64b10fa24/LICENSE)**　【插件协议】适用文档、规范、计划或代码。以 Claude Code 主持的[通用评审](https://github.com/AltimateAI/claude-consensus/blob/dde9164e495998c08b7264aa264d81e64b10fa24/plugins/consensus/commands/review.md#L8-L39)为例，[可选原生通道](https://github.com/AltimateAI/claude-consensus/blob/dde9164e495998c08b7264aa264d81e64b10fa24/plugins/consensus/commands/review.md#L253-L317)有 codex exec、agy，Claude 自审。[收敛轮](https://github.com/AltimateAI/claude-consensus/blob/dde9164e495998c08b7264aa264d81e64b10fa24/plugins/consensus/commands/review.md#L486-L534)让成员读综合稿，仍有分歧可再来一次。修改的是共同结论。[随附配置](https://github.com/AltimateAI/claude-consensus/blob/dde9164e495998c08b7264aa264d81e64b10fa24/plugins/consensus/consensus.config.json#L1-L39)含 OpenRouter 及其他模型，不能原样套用。优点是能找出主持人误归纳，不能推定每人读到另两人的原稿。

**[deployhq/review-council](https://github.com/deployhq/review-council/tree/6729fa65b33009dc61b3af8f324a8201956c4601) · `6729fa65b` · [MIT](https://github.com/deployhq/review-council/blob/6729fa65b33009dc61b3af8f324a8201956c4601/LICENSE)**　【插件协议＋执行脚本】适用 PR、代码与计划。Claude 体系主持，[探测 Codex 和 Google 席](https://github.com/deployhq/review-council/blob/6729fa65b33009dc61b3af8f324a8201956c4601/skills/run/SKILL.md#L78-L124)，[脚本](https://github.com/deployhq/review-council/blob/6729fa65b33009dc61b3af8f324a8201956c4601/scripts/rc-invoke-provider.sh#L285-L337)支持 agy、gemini 等路径，须确认实际模型。[反驳筛选](https://github.com/deployhq/review-council/blob/6729fa65b33009dc61b3af8f324a8201956c4601/skills/run/SKILL.md#L677-L722)对已获两家佐证的发现可跳过，余项送异家族复核，[裁判](https://github.com/deployhq/review-council/blob/6729fa65b33009dc61b3af8f324a8201956c4601/skills/run/SKILL.md#L731-L763)去重、定级。可借鉴“可复算的争议按事实定级”。未证明全员互评或无额外计费，自动转通道不采用。

### 2.4　并行基线与容易混淆的产品

**[team-attention/agent-council](https://github.com/team-attention/agent-council/tree/79a13ee5ac48b12bc65e295fc26ca5aa9c6ebd7a) · `79a13ee5a` · [MIT](https://github.com/team-attention/agent-council/blob/79a13ee5ac48b12bc65e295fc26ca5aa9c6ebd7a/LICENSE)**　【调度源码＋配置】[成员命令](https://github.com/team-attention/agent-council/blob/79a13ee5ac48b12bc65e295fc26ca5aa9c6ebd7a/council.config.yaml#L14-L43)含 claude、codex、gemini，默认剔除主持席。[任务入口](https://github.com/team-attention/agent-council/blob/79a13ee5ac48b12bc65e295fc26ca5aa9c6ebd7a/skills/agent-council/scripts/council-job.js#L356-L396)并发启动成员，[宿主流程](https://github.com/team-attention/agent-council/blob/79a13ee5ac48b12bc65e295fc26ca5aa9c6ebd7a/skills/agent-council/SKILL.md)收集并综合。适合问第二意见，所查路径未见把其他成员稿再交给每位评委。

**两个机制对照。** [MAGI Researchers](https://github.com/Axect/magi-researchers/tree/9343c611032e30eefde51635c998305dfbbcecb9)（[MIT](https://github.com/Axect/magi-researchers/blob/9343c611032e30eefde51635c998305dfbbcecb9/LICENSE)）的[研究协议](https://github.com/Axect/magi-researchers/blob/9343c611032e30eefde51635c998305dfbbcecb9/skills/research-brainstorm/SKILL.md#L30-L55)由 Claude 主持，Gemini 与 Codex 通过 MCP [相互评论](https://github.com/Axect/magi-researchers/blob/9343c611032e30eefde51635c998305dfbbcecb9/skills/research-brainstorm/SKILL.md#L557-L584)，高深度可[答辩和修正](https://github.com/Axect/magi-researchers/blob/9343c611032e30eefde51635c998305dfbbcecb9/skills/research-brainstorm/SKILL.md#L625-L669)。允许用 Claude 子代理代席，不能把双向交锋算成三家六向。另一个常见参照 [Karpathy LLM Council](https://github.com/karpathy/llm-council/blob/92e1fccb1bdcf1bab7221aa9ed90f9dc72529131/backend/council.py#L8-L149)有收集、排名、主席综合，但 [OpenRouter 计费路径](https://github.com/karpathy/llm-council/blob/92e1fccb1bdcf1bab7221aa9ed90f9dc72529131/README.md#L35-L44)不符合本项目。所查 [提交目录](https://github.com/karpathy/llm-council/tree/92e1fccb1bdcf1bab7221aa9ed90f9dc72529131)未见根 LICENSE，不把它列为许可已核的复用候选。

## 3　自己已有的能力与回执

**范围。** 本次只读 [skills/council](../../skills/council/SKILL.md)、[原脱敏评审本](../research/council/2026-12-26-sme-tmap-roadmap-19bf/brief.md)、[预检](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/preflight.json)、[run.json](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/run.json)、[评议全文](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/review.md)和[主持报告](../research/council/2026-12-26-sme-tmap-roadmap-19bf/report.md)。历史对象是八项地图 v0.1 和 Roadmap v1。**本架构稿没有送外部评审。** 旧报告中的投入、时限与收入讨论均不得覆盖 [D-012 至 D-014](DECISIONS.md)及 [Roadmap v1.1](ROADMAP-90D.v1.1.review.md)。

| 席位 | 真实客户端记录 | 请求模型 | 回执显示 | 三轮 token 字段合计 |
|---|---|---|---|---:|
| A | Codex CLI | `gpt-6.3-astra` | 3 次均没有 reportedModel，只能确认请求和成功记录 | 74,876 |
| B | Antigravity CLI，agy-gemini | `gemini-4-neon-medium` | 3 次标识与请求一致 | 94,245 |
| C | Antigravity CLI，agy-claude | `claude-sonnet-5-5-medium` | 3 次标识与请求一致，不能据此称使用了原生 Claude Code 或 Anthropic 订阅 | 98,231 |

**独立复核方法。** 用本地只读解析比对。runId 为 `1f2db777-8ef2-47d5-b6ab-6cb7b44128e6`，run.json 的 SHA-256 为 `8a902e960437cb1273912c4bd5d2b39bea1391fce2b88023fb69d16d817a1a48`。brief 去首尾空白后与运行材料一致。将运行 ID、对应 panel 席位元数据及 receipt 合成预期记录，九份独立任务文件逐项深比较均一致。成功 9/9，pending 为空。定向评语和回应按反向键逐一检查非空，三份 decision 均存在。只表示本地文件内部一致，未向服务商核账或认证实际后端模型。

| 阶段和原件 | 输入与产出 | 北京时间起止 | 同轮启动差 | 轮次墙钟 | token 字段 |
|---|---|---|---:|---:|---:|
| 初稿 [A](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/draft-A.json) · [B](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/draft-B.json) · [C](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/draft-C.json) | 同一材料，3 份提议、风险和验证 | 20:53:41.251–20:54:27.895 | 3 ms | 46.644 s | 94,158 |
| 互评 [A](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/review-A.json) · [B](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/review-B.json) · [C](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/review-C.json) | A 评 B/C，B 评 A/C，C 评 A/B | 20:54:27.900–20:55:03.828 | 3 ms | 35.928 s | 87,604 |
| 回应 [A](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/reply-A.json) · [B](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/reply-B.json) · [C](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/reply-C.json) | 每席收到指向自己的两条质疑，逐项回应，另写修订决定 | 20:55:03.830–20:55:42.986 | 2 ms | 39.156 s | 85,590 |

第一轮结束后 5 ms 启动第二轮，再间隔 2 ms 启动第三轮。全程 121.735 秒，九个任务时长之和 241.374 秒。总计 267,352 个记录单位。按当前[解析逻辑](../../skills/council/scripts/clients.mts#L83-L106)，Codex 加输入和输出，agy 读 total_tokens，标识取 init.model。各端缓存、推理、赠额和计费口径未对齐，不换算成人民币，也不能据此称边际现金成本为零。上面不计组稿、主持核查或故障处理。

**一条可追踪的争议。** [C 对 A 的意见](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/review-C.json)指出合成验证预算可能覆盖不了确认后换件。[A 的回应](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/tasks/reply-A.json)保留上限并处理未验证项。[主持报告](../research/council/2026-12-26-sme-tmap-roadmap-19bf/report.md#L24-L36)记录了取舍及仍未消除的分歧。可核到主持人写出证据处置，不能据此推定负责人批准，也没有第四轮模型裁判回执。三席使用两个入口，其中两个席位同用 agy，不能推断三条独立的计费、网络或故障路径。

### 现有实现到底保障了什么

| 查阅点 | 已有 | 仍需保持的区别 |
|---|---|---|
| [席位校验](../../skills/council/scripts/rounds.mts#L32-L56)、[题面组装](../../skills/council/scripts/rounds.mts#L89-L106) | 核三家与别名，互评排除己稿作为评审对象，第三轮只给自身原案和针对自己的质疑及共同材料 | 代号隐藏署名，不能消除文风线索或相关偏差。历史回执没有逐请求服务商签署的完整输入证明 |
| [并发和阶段屏障](../../skills/council/scripts/rounds.mts#L130-L175)、[主持约定](../../skills/council/SKILL.md#L46-L58) | 同轮前冻结题面，并行保存，失败不进入下一轮。`rounds-complete` 后另做主持裁决 | 保存任务记录不保证任意崩溃后逐调用无重复续跑。先对存量回执，缺证时标未完成，禁止拼接不同运行 |
| [Blood 独立评审](../blood-harness/pkg/harness/review.blood#L777-L869) | 冷启动、并行、评委互不交流，聚合严重问题并记录跳过项 | 适合冻结代码差异的独立审查。它的最低家族判断与本项目固定三席有别，不能拿并行绿灯证明已完成答辩 |

## 4　订阅限定与去留

**外部前提。** Google 在 [2026-06-18 的迁移公告](https://github.com/google-gemini/gemini-cli/discussions/28017)及[预告](https://github.com/google-gemini/gemini-cli/discussions/27274)说明，原生 Gemini CLI 停止服务相应免费个人、Google AI Pro 与 Ultra 个人账号。不能从旧仓库的 gemini 命令推断今日个人订阅可用。企业或 API 资格另核，本项目不切换。Google 的 [Antigravity 计划](https://antigravity.google/docs/plans/)有超额积分选项，[模型目录](https://antigravity.google/docs/models/)另列可用范围。OpenAI [Codex 计划说明](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)与 Anthropic [Claude 用量积分](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)均要区分订阅和附加用量。后者只在使用相应 Claude 直连账户时适用，不能用来解释 agy 账单。

**本地三处差异影响复用。**

1. [Skill 当前默认](../../skills/council/SKILL.md#L13-L31)及 [frontier 组合](../../skills/council/scripts/frontier.mts#L8-L20)含 Grok。普通 runner 的[默认席位](../../skills/council/scripts/rounds.mts#L5)虽然是旧三家，但[配额路由](../../skills/council/scripts/quota.mts#L59-L88)可换席。两种默认都不能直接视为项目授权。
2. [参数解析](../../skills/council/scripts/council.mts#L46-L60)把 `--no-fallback` 传为 fixed。[普通 panel 构造](../../skills/council/scripts/rounds.mts#L40-L56)没有从这个开关产生 subscriptionOnly。[客户端命令](../../skills/council/scripts/clients.mts#L14-L44)只有相应标志成立才为 agy 传关闭额外积分设置，另有[子进程环境筛选](../../skills/council/scripts/clients.mts#L135-L143)。只固定席位不足以证明仅用订阅。
3. 历史[预检与策略](../research/council/2026-12-26-sme-tmap-roadmap-19bf/panel/preflight.json)记录 noFallback、subscriptionOnly 均为真，reason 为 fixed。共享周窗口当时约 2.63%，五小时窗口为 100%。[历史说明](../research/council/2026-12-26-sme-tmap-roadmap-19bf/report.md#L19-L22)记录另经 plan 和 runPanel 传入限制。它是过去一次运行的证据，不能证明现在还剩多少、以后两席都会成功或没有额外扣费。

**建议保留但默认关闭。** 未来仅在获准的公开、合成或逐服务批准的脱敏评审本中使用。对 Codex、Gemini、Claude 同时固定入口和模型，逐席确认订阅身份、额外用量关闭、可用余量、实际输入及输出去向。匿名意见也要允许跨服务流转。任何缺席、模型偏离、额度或账费路径不明、材料越界都停止，交人工处理。未回报模型须标未知，需要严格模型证明时本次历史记录不合格。不换 Grok、不走按量 API、不调整账户。严格私有环境禁用外部三席。

**如何证明值得。** 与规则加单人复核同题比较，核每条新增意见是否真的改变判断、抓到什么关键错误、引入几次误报及增加多少人工分钟、等待时间和额度。无新增可验证纠错或复核负担更重，就保留原方法。禁止让多模型表决替代金额公式、原件条款、法定权限或人工批准。

**取证边界。** 上述外部软件的协议、脚本和开源许可已静态查阅，未核所有分支、第三方依赖与实际账号。此次没有发起模型评审、订阅预检、API 探针或付费动作，也未修改任何 Skill。
