# 实施计划

| 里程碑 | 实施范围 | 退出条件 |
| --- | --- | --- |
| 1 | pnpm workspace、Contracts、SQLite、Event Bus、Mock、Fastify、React | Mock 流、终态、回放及失败注入可重复验收 |
| 2 | 发现、Codex App Server、OpenCode v2 HTTP/SSE、Session Center | 两个真实 Adapter 分别验证创建、模型回复、恢复及控制 |
| 3 | Room、启动屏障、成员快照、Durable Inbox、Room MCP | 双向跨 Harness 协作及阻塞项有明确证据 |
| 4 | v1、DeepSeek、Claude、外部 Adapter、Manifest | 每个发行版本独立验收 |
| 5 | Task Board、Git worktree、证据、决策、Finalizer、预算 | 一项真实任务有可重跑的统一结果 |
| 6 | 分屏、时间线、重连、审批、进程恢复、安全与 UI 测试 | 本机可启动，失败可见，回归可重复 |

需确认的产品选择包括未安装 Harness 的安装与认证、跨项目工作目录、交互审批方案与远程访问。实现默认使用当前 Provider 和已有权限。
