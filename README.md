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

在 **本机 Agent** 中扫描并查找原生会话，或在 **会话** 中创建受管会话。扫描通过实际接口握手判断可用性。CLI 版本用于展示和匹配协议探测顺序。Codex App Server 与 OpenCode v1、v2 各自使用对应协议。其他 CLI 可通过[外部适配器](docs/ADAPTER_PROTOCOL.md)接入。

可以在启动工作台时设置 `WORKSHOP_CODEX_MODEL`，为工作台发出的 Codex 任务指定当前账号可用的模型。此设置也适用于恢复已有会话。

创建会话时可浏览本机文件夹或手动输入绝对路径，提交时会验证目录。受管会话支持发送、恢复和中断，支持原生记录的接口可直接查看会话历史。发现的外部原生会话为只读。

### 协作室

1. 创建协作室时选择一次工作目录。成员默认以只读方式在此目录工作。支持写入的成员可显式启用独立 Git worktree，此时共享目录需位于有已提交 HEAD 的 Git 仓库中。
2. 添加成员或关联同目录下的只读会话。点击成员名称可查看该成员的输入、输出和原生记录，再返回协作室。原有草稿缺少协作室目录时，可在添加成员前选择目录。
3. 开始任务时选择协作方式。**分析与汇总**会安排独立调查、双向复核和统一结论，最多自动修订一轮。**代码任务与产物验证**会保留一份待验证的草稿。**自由协作**保留手动复核流程。
4. 时间线里可以查看各成员的 Markdown 输出。收件箱区分 Harness 已接收和收件人已读取收件箱。点击 **停止协作室** 可停止受管成员执行并取消待投递消息。现有卡住的协作室可通过 **继续协作并汇总** 恢复。
5. 在 **任务看板** 记录分工、决策和文件路径。进入 **复核任务** 后，验证文件包含预期内容，再记录最终结果和 SHA-256。

协作工具在支持的本机接口上按成员加载。OpenCode 使用私有进程的临时 MCP 接口配置。

## 验收命令

```bash
npx --yes pnpm@11.25.0 build
npx --yes pnpm@11.25.0 test
WORKSHOP_CHROME_CHANNEL=chrome npx --yes pnpm@11.25.0 test:e2e
npx --yes pnpm@11.25.0 test:integration
WORKSHOP_TEST_STEER=1 npx --yes pnpm@11.25.0 test:integration
npx --yes pnpm@11.25.0 test:room
WORKSHOP_TEST_WRITE=1 npx --yes pnpm@11.25.0 test:room
npx --yes pnpm@11.25.0 exec tsx tests/convergence.integration.ts
```

浏览器命令使用 Chrome。也可以安装 Playwright 自带的 Chromium 并省略 `WORKSHOP_CHROME_CHANNEL`。真实测试使用当前 Harness Provider，创建临时目录和实际原生测试 Session。

[版本与证据](docs/COMPATIBILITY.md) · [分阶段验收](docs/MILESTONE_REPORT.md) · [Adapter 注册](docs/ADAPTER_PROTOCOL.md)
