# 分阶段验收

## 1 基础框架

- 已交付 pnpm workspace、TypeScript Contracts、SQLite、事件总线、Fastify HTTP/WebSocket、React 页面和 Mock Adapter。
- 主要模块为 packages/contracts、apps/server/src/store.ts、apps/server/src/adapter.ts 和 apps/web。
- Vitest 验证正常流、工具状态、明确终态、断线、失败、超时、重复事件、中断、事务和数据库重开后的重放。该阶段使用测试 Adapter。
- 下一阶段为原生 Session 接入。

## 2 Session Center

- 已交付本机版本扫描、发现、原生历史、创建、恢复、流式消息和中断。Codex 与 OpenCode v2 使用独立实现。
- 主要模块为 apps/server/src/native、apps/server/src/sessions.ts 和 Session Center。
- 真实 Codex 0.171.0-alpha.13.2 和 OpenCode v2.3.2 通过列表、创建、两次模型回复、文本历史、恢复和中断。两套 Adapter 使用各自的协议合同测试。活跃 steering 请求在独立集成测试中获得接受。
- 外部 Session 默认只读。原生历史限最近 100 条可见记录。自动识别的发行版之外显示未支持。下一阶段为加入 Room 和验证独立上下文。

## 3 Collaboration Room

- 已交付成员绑定和解绑、启动就绪检查、成员快照、持久化收件箱、消息路由、有限自动投递及 Room MCP。
- 主要模块为 apps/server/src/rooms.ts、apps/server/src/room-mcp.ts 和 Room 面板。
- 真实 Room 任务中两个 Harness 各算出 16、互发 MCP 消息，忙时排队并在空闲时唤醒，随后各自复核。Room 在独立审阅和文件检查后完成。
- 成员专属 MCP 配置在受管进程有效。重启后无法自动为原来成员续发令牌。实时 steer 经原生请求验收，模型是否在同一 Turn 采纳新指令未作为完成证据。下一阶段为扩展 Harness 注册。

## 4 Harness 扩展

- 已交付 Manifest 和带版本握手的外部进程协议，及 OpenCode v1、DeepSeek Harness 和 Claude Code 的发现。
- 主要模块为 apps/server/src/native/discovery.ts、apps/server/src/native/external.ts 和 Adapter 协议文档。
- External Adapter 协议通过本机测试进程的合同测试。未执行用户自定义 CLI。
- 本机未安装 OpenCode v1、DeepSeek Harness 或 Claude Code，三个生产 Adapter 未交付。继续该阶段需要确定目标发行版并准备各自的本机可执行文件和 Provider 环境。

## 5 代码协作

- 已交付 Task Board、分工、决策记录、共享文件路径与 SHA-256、独立 Git worktree、完成条件、Finalizer 和投递预算。
- 主要模块为 Room Runtime、SQLite room_records 与 Room Task Board。
- 真实 Git worktree 测试中，显式获准写入的 Codex 生成 checksum.mjs，Node 通过语法检查，原仓库和 OpenCode worktree 均没有该文件。两端随后通过 Room 消息完成复核。最终结果关联产物的内容匹配和 SHA-256。
- 文件验收目前提供字面内容检查，不自动执行 Agent 生成的程序。跨 worktree 补丁合并以及面向任意仓库的测试执行待实现。

## 6 产品完善

- 已交付两栏 Session 对照视图、WebSocket 断线重连、事件回放、受管子进程和未知状态标注。
- 主要模块为 apps/web、apps/server/src/http.ts 和 apps/server/src/main.ts。
- Build、Vitest 和三条 Playwright 浏览器测试通过。浏览器测试覆盖创建、消息流、刷新后重放、断线后补齐、窄屏 Room 和独立成员。HTTP 测试拒绝跨来源和缺少写请求头的请求。
- 通用交互审批、跨进程接管、进程重启后 Room MCP 恢复、Windows/Linux 验证未完成。后续产品工作优先补齐真实 Harness 和这些恢复路径。

## Issue #1 更新

- 基于实际接口探测选择 Codex App Server、OpenCode v1 或 v2，版本号仅用于显示和探测顺序。
- 协作室统一配置本机目录。只读成员共享该目录，获准写入的成员使用独立 Git worktree。目录可在界面浏览和校验。
- 中文界面区分用户、Agent 和协作室消息。成员会话可直接打开。停止协作室会取消待投递消息，并停止成员私有进程或中断对应会话。
- macOS 上的真实 Codex 与 OpenCode v2 完成同目录协作、中文与 Emoji 双向投递。临时安装的 OpenCode v1 通过发现、协作工具、创建、查看历史、恢复和停止。Windows 原始问号案例待复现。
