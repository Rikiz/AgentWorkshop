# 架构

浏览器通过同源 HTTP 发出命令，通过 WebSocket 接收持久化事件。Fastify 把请求交给 Session Manager 和 Room Runtime。Adapter 负责原生协议、所有权边界和事件归一化。SQLite 存储 Workshop 目录与时间线。

| 模块 | 责任 |
| --- | --- |
| Contracts | 能力、Session、Turn 和可持久化事件 |
| Persistence | 单写者 SQLite、事件去重、序号和重放 |
| Adapters | 发现与版本验证、本地协议、原生运行状态 |
| Session Manager | 原生 ID 映射、Turn 状态、工作台控制权 |
| Room Runtime | 成员、启动屏障、消息路由、投递预算与任务状态 |
| Web UI | 选择 Harness 和 Session、操作 Room、查看事件 |

原生 Session 是对话权威。已发现的外部 Session 默认只读。运行控制只作用于明确归属的 Session 和当前进程。断线后的未知状态需通过权威接口对账。

Room 计划在启动屏障后冻结成员快照。共享消息和每个收件人投递项在同一事务中写入。默认保留在 inbox，显式请求才可唤醒或 steer。独立 Session 发送用户输入时没有 Room 指令。

## 已实现的行为

Room 只在全部成员就绪时启动，每次投递先记入 Durable Inbox。忙碌成员的待唤醒消息等到终态再调用模型。每个 Room 限 12 次自动投递、8 个成员和 100 条收件箱项。协作室保存一个工作目录。成员默认共享同一个只读目录，获准写入的成员进入自己的 Git worktree。终态、审阅、完成分别保留，完成需要关闭显式分工并通过用户指定的文件内容检查。共享文件只保存路径和哈希，文件内容不进入 Room 事件。

停止请求先冻结投递，再停止成员的私有进程或中断共享进程中的对应会话。待投递消息进入已取消状态，来源标注和历史仍可查看。
