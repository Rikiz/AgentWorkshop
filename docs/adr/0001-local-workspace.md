# ADR 0001 本地工作台

状态为采纳。使用 pnpm、TypeScript、Fastify、React、Vite、Zod、WebSocket 和 Node 自带 SQLite。SQLite 无需额外原生编译，要求 Node >=22.13，首次验证使用 Node 25。

Codex App Server 与 OpenCode v2 HTTP/SSE 分别建模。没有已验证协议的 Harness 保留发现状态。前台受管进程避免接管第三方进程和改动全局配置。
