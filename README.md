# Agent Workshop

本地优先的 Coding Agent 工作台。Session Center 浏览和控制原生 Session。Collaboration Rooms 让独立的 Harness 通过成员工具共享任务、收件箱和验证证据。

## 本机启动

需要 Node.js 22.13 或更新版本（包含 `npm` 和 `npx`）、Git。真实 Session 使用本机 Harness 和它当前配置的 Provider。

在项目目录执行以下命令。`npx` 会在首次运行时下载项目固定的 pnpm 11.25.0，无需全局安装 pnpm。

```bash
node --version
npx --yes pnpm@11.25.0 install --frozen-lockfile
npx --yes pnpm@11.25.0 dev
```

在浏览器打开 [本地工作台](http://127.0.0.1:4789)。数据默认保存在用户目录的 `.agent-workshop` 下。使用 `WORKSHOP_DATA` 和 `WORKSHOP_PORT` 可选择独立数据目录与端口。已有构建可以用 `npx --yes pnpm@11.25.0 start` 启动。

### 独立 Session

在 **Harnesses** 中扫描并发现原生 Session，或在 **Sessions** 中创建受管 Session。原生历史和 Workshop 活动可切换查看。已发现的外部 Session 只读，工作台可发送、恢复和中断自己创建的 Session。Mock 在界面中标为测试 Adapter。

### 协作 Room

1. 在 **Rooms** 中创建聊天室，分别配置 Codex 和 OpenCode v2 成员。通过 **Provision member** 配置的真实成员拥有各自的 Room MCP 权限。
2. 留空 Git 路径会为每个成员创建独立目录。填写有已提交 HEAD 的 Git 仓库会创建独立 detached worktree。Codex 可以显式启用该 Worktree 的写权限。OpenCode v2 以受限模式运行。
3. 启动任务，在成员和时间线中查看执行状态。**Durable inbox** 显示普通、排队和已接受消息。已创建的独立 Session 也可链接到 Room，工作台不会向已有 Session 自动注入 MCP 配置。
4. 在 **Task board** 记录分工、决策以及共享文件路径和哈希。成员终态后进入 **Review result**，检查文件包含指定内容，再记录最终结果和 SHA-256。

## 验收命令

```bash
npx --yes pnpm@11.25.0 build
npx --yes pnpm@11.25.0 test
WORKSHOP_CHROME_CHANNEL=chrome npx --yes pnpm@11.25.0 test:e2e
npx --yes pnpm@11.25.0 test:integration
WORKSHOP_TEST_STEER=1 npx --yes pnpm@11.25.0 test:integration
npx --yes pnpm@11.25.0 test:room
WORKSHOP_TEST_WRITE=1 npx --yes pnpm@11.25.0 test:room
```

浏览器命令使用 Chrome。也可以安装 Playwright 自带的 Chromium 并省略 `WORKSHOP_CHROME_CHANNEL`。真实测试使用当前 Harness Provider，创建临时目录和实际原生测试 Session。

[版本与证据](docs/COMPATIBILITY.md) · [分阶段验收](docs/MILESTONE_REPORT.md) · [Adapter 注册](docs/ADAPTER_PROTOCOL.md)
