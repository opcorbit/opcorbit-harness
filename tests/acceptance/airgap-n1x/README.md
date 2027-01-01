# T4 N1X 断网验收

先准备仓库锁定的 Node 24、pnpm 10.33.3 和离线依赖缓存。在仓库根目录运行：

```bash
pnpm exec vitest run tests/acceptance/airgap-n1x/airgap-n1x-acceptance.test.ts
pnpm run verify:commercial-isolation
```

默认 `vitest.config.ts` 的 `tests/**/*.test.ts` 会发现这份用例，CI 的无筛选 Vitest 命令也会执行它。

测试在同一个进程中启动绑定 `127.0.0.1` 的一次性 HTTP 测试服务，由操作系统分配端口。vLLM 测试服务返回确定性的工具调用和最终回复。生产 N1X 适配器使用默认传输完成两轮真实 HTTP 请求，测试核对原始响应、工具回填、审计字段和退出状态。Plane 1 路由以商业配置执行，校验 opt-in 已打开的情况下依然返回正式的 404 错误码。离线桥验证签名撤权和重连证明后，测试调用方更新共享水位，生产 C01 检查在下一次写入之前拦截请求。

进程探针拦截 Node 进程内的 `fetch`、`http(s).request/get`、`net`/`tls` TCP socket 连接（含 `hostname` 选项与自定义 `lookup` 拦截）和 `dns` 查询函数。它仅放行 `127.0.0.1`、`::1` 和 `localhost` 连接目标，拒绝自定义 `lookup` 与 DNS 查询；被拦截调用只记入 `blocked` 而不计入 `observed`。Node 对数字环回地址的默认 `lookup` 快速路径无需域名解析，可以继续执行。探针先用保留域名和对抗选项完成自检；业务测试会对任何被拦截的调用报错，即使业务代码捕获了原始异常。UDP `dgram`、子进程/外部二进制调用及物理网络隔离不在该进程内探针覆盖范围内。

适配器的默认产品契约允许环回、RFC1918 以及合规的 `.lan` 和 `.local` 别名。本套件进一步设置 `allowedPrivateHosts: ['127.0.0.1']`，分别验证公网地址、未授权私网、局域网别名和空端点在写入前被拒绝。断连场景由本地服务主动关闭 socket 触发。

本地运行验证 Node 进程的可观测出网边界、商业路由硬拒绝和适配器闭环。物理验收需要拔除 N1X 公网链路或在外部防火墙阻断公网，再用现场 vLLM 复核。现场还应留存设备的网络隔离和 DNS 观测证据。仓库会话路由、数据库、真实模型、操作系统工具沙箱及分发构建产物需要各自的实物验收。
