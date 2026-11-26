# 环境调研与兼容性

调研日期为 2026-11-26。仓库为刚初始化的 Git 仓库。主机为 macOS 26.5.2 arm64，Node 25.2.1、pnpm 11.25.0、Git 2.50.1，Node 内置 SQLite 3.51.1。未安装全局软件。

| Harness | 本机证据 | 官方能力与边界 |
| --- | --- | --- |
| Codex CLI 0.171.0-alpha.13.2 | CLI 版本、精确版本生成的 JSON Schema、实际 stdio 初始化及线程 list/loaded list/start/read。CLI 显示已通过 ChatGPT 登录。 | 线程 resume、Turn start/interrupt/steer、文本增量、completed/interrupted/failed 终态、实验 thread queue、双向审批、MCP 状态与插件均有协议证据。私有 App Server 的 loaded list 只证明该实例视野。 |
| OpenCode v2.3.2 | 版本、CLI 帮助和隔离 XDG 的 loopback 服务。未认证返回 401，临时 Basic Auth 请求获接受。 | 发行源码有 session list/create/get/prompt/interrupt、SSE、权限、MCP 和插件。prompt 接收 steer/queue。interrupt 只适用于当前进程拥有的 execution。 |
| OpenCode v1 | PATH 的 OpenCode 为 v2；未发现 v1 可执行文件。 | 维护线有 v1.19.6；legacy HTTP/SDK 是独立契约。 |
| DeepSeek Harness | PATH 和常见应用目录未发现 dsh。 | 官方 SDK 有 JSON-RPC 初始化和审批能力，需要按本机发行版本验证。 |
| Claude Code | PATH 和常见安装位置未发现 claude。 | 官方 Agent SDK 支持结构化流、继续 Session 和权限回调；真实版本、并发和外部控制待实测。 |

## 真实验收

- Codex 与 OpenCode v2 均通过列表、创建、两次模型回复、流式增量、原生文本历史、继续 Session、中断。活跃 steering 请求被两个 Harness 接受。单独的 OpenCode 和 Codex 合同测试确认只投影可见文本与白名单事件。
- 两个真实模型在独立目录并行算出校验和 16，通过真实 MCP 互发消息，随后通过 Workshop 排队和空闲唤醒分别复核。带 Git worktree 的变体进一步验证了 Codex 的显式写入授权、Node 语法检查和原仓库隔离。
- Codex 原生 thread queue 在本机 schema 中出现。Room 的排队和重放由 Workshop SQLite 管理。OpenCode v2 的 prompt API 使用自身 queue/steer 选项。
- 外部 Session 所有权及跨进程中断语义保守处理。发现结果默认只读。原生工具交互审批、进程崩溃后重建会员 MCP 连接和端到端 live steering 模型采纳仍待验收。
- OpenCode v1、DeepSeek Harness、Claude Code 在本机没有可用二进制。其生产 Adapter 尚未交付。

- [Codex 精确发行版](https://github.com/openai/codex/releases/tag/rust-v0.171.0-alpha.13.2)
- [Codex App Server](https://developers.openai.com/codex/app-server/)
- [OpenCode v2.3.2 Session 协议源码](https://github.com/anomalyco/opencode/blob/v2.3.2/packages/protocol/src/groups/session.ts)
- [OpenCode v2 API](https://opencode.ai/docs/api)
- [OpenCode v1.19.6](https://github.com/anomalyco/opencode/releases/tag/v1.19.6)
- [DeepSeek SDK](https://github.com/deepseek-ai/deepseek-harness/blob/master/python/sdk/README.md)
- [Claude Code 官方编程接口](https://code.claude.com/docs/en/headless)
