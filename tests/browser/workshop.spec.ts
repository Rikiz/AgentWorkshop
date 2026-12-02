import { test, expect } from "@playwright/test";

test("creates a session, streams a mock reply and replays the timeline on reload", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("本地服务已连接")).toBeVisible();
  await page.getByRole("button", { name: "新建会话", exact: true }).last().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("名称").fill("Browser smoke session");
  await dialog.getByLabel("Agent").selectOption("mock");
  await dialog.getByRole("button", { name: "创建会话" }).click();
  await expect(page.getByRole("heading", { name: "Browser smoke session" })).toBeVisible();
  await page.getByLabel("消息", { exact: true }).fill("hello from the browser");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("模拟回复完成")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Browser smoke session", exact: true }).click();
  await expect(page.getByText("模拟回复完成")).toBeVisible();
});

test("provisions isolated room members and starts their task on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 410, height: 900 });
  await page.goto("/");
  await page.getByRole("button", { name: /^协作室/ }).click();
  await page.getByRole("button", { name: "新建协作室", exact: true }).last().click();
  await page.getByRole("dialog").getByLabel("名称").fill("Browser collaboration");
  const directory = page.getByRole("dialog").getByLabel("工作目录");
  const cwd = await directory.inputValue();
  await directory.fill("/workshop-missing-directory");
  await page.getByRole("button", { name: "验证路径" }).click();
  await expect(page.getByText("工作目录不存在、无法访问或不是文件夹。")).toBeVisible();
  await directory.fill(cwd);
  await page.getByRole("button", { name: "浏览文件夹" }).click();
  await page.getByRole("button", { name: "使用此文件夹" }).click();
  await page.getByRole("button", { name: "创建协作室", exact: true }).click();

  for (const title of ["Test reviewer A", "Test reviewer B"]) {
    await page.getByRole("button", { name: "添加成员", exact: true }).click();
    await page.getByLabel("成员名称").fill(title);
    await page.getByRole("combobox", { name: "Agent", exact: true }).selectOption("mock");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await expect(page.getByRole("button", { name: `查看 ${title} 的会话` })).toBeVisible();
  }
  await page.getByLabel("协作任务").fill("请比较两份复核结果 ✅");
  await page.getByRole("combobox", { name: "协作方式" }).selectOption("manual");
  await page.getByRole("button", { name: "开始任务", exact: true }).click();
  const timeline = page.getByRole("region", { name: "活动时间线" });
  await expect(timeline.getByText("请比较两份复核结果 ✅")).toBeVisible();
  await expect(timeline.getByText("用户", { exact: true })).toBeVisible();
  await expect(timeline.getByText("Test reviewer A", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "成员与看板" }).click();
  await expect(page.getByText("10 次投递剩余")).toBeVisible();
  await expect(page.getByText("已完成", { exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "查看 Test reviewer A 的会话" }).click();
  await expect(page.getByRole("heading", { name: "Test reviewer A" })).toBeVisible();
  await expect(timeline.getByText("模拟回复完成")).toBeVisible();
  await page.getByRole("button", { name: "返回协作室" }).click();
  await page.getByRole("button", { name: "成员与看板" }).click();
  await page.getByRole("button", { name: "停止协作室" }).click();
  await expect(page.getByText("已停止", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "复核任务", exact: true }).click();
  await expect(page.getByRole("button", { name: "验证产物", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(410);
});

test("links a paused room to its recovery action before suggesting review", async ({ page }) => {
  const { cwd } = await (await page.request.get("/api/state")).json();
  const { id } = await (await page.request.post("/api/rooms", {
    headers: { "X-Workshop": "1" }, data: { cwd, title: "暂停的调查" },
  })).json();
  await page.route("**/api/state", async route => {
    const response = await route.fetch();
    const state = await response.json();
    Object.assign(state.rooms.find((room: { id: string }) => room.id === id), { phase: "active",
      task: "调查", workflow: { stage: "findings", mode: "analysis", lead: "", jobs: [], revised: false, findings: {}, reviews: {},
        blocked: "当前 Codex 接口拒绝了所选模型。" } });
    state.roomReadiness[id] = { start: [], review: [], openAssignments: [] };
    await route.fulfill({ response, json: state });
  });
  await page.goto("/");
  await page.getByRole("button", { name: /^协作室/ }).click();
  await page.getByRole("button", { name: "暂停的调查", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("当前 Codex 接口拒绝了所选模型");
  await page.getByRole("button", { name: "前往成员区恢复" }).click();
  await expect(page.getByRole("button", { name: "恢复当前检查点" })).toBeFocused();
});

test("clones room settings into a new room in the same workspace group", async ({ page }) => {
  const { cwd } = await (await page.request.get("/api/state")).json();
  const post = (path: string, data: object) => page.request.post("/api" + path, { headers: { "X-Workshop": "1" }, data });
  const source = await (await post("/rooms", { cwd, title: "复制来源" })).json();
  const member = await (await post(`/rooms/${source.id}/provision`, { harness: "mock", title: "调查员" })).json();
  await post(`/rooms/${source.id}/lead`, { member: member.id });

  await page.goto("/");
  await page.getByRole("button", { name: /^协作室/ }).click();
  const workspace = page.getByRole("region", { name: source.cwd, exact: true });
  await workspace.getByRole("button", { name: source.title, exact: true }).click();
  await page.getByRole("button", { name: "复制协作室", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "复制协作室" });
  await dialog.getByLabel("名称").fill("独立调查");
  await dialog.getByRole("button", { name: "创建副本" }).click();

  await expect(page.getByRole("heading", { name: "独立调查" })).toBeVisible();
  await expect(workspace.getByRole("button", { name: source.title, exact: true })).toBeVisible();
  await expect(workspace.getByRole("button", { name: "独立调查", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "查看 调查员 的会话" })).toBeVisible();
  const lead = page.getByLabel("选择主 Agent");
  await expect(lead.locator("option:checked")).toHaveText("调查员");
  expect(await lead.inputValue()).not.toBe(member.id);
});

test("persists the chosen lead and distinguishes conversation roles with selectable avatars", async ({ page }) => {
  await page.setViewportSize({ width: 410, height: 900 });
  const { cwd } = await (await page.request.get("/api/state")).json();
  const post = (path: string, data: object) => page.request.post("/api" + path, { headers: { "X-Workshop": "1" }, data });
  const room = await (await post("/rooms", { title: "主 Agent 与头像验收", cwd })).json();
  const base = `/rooms/${room.id}`;
  await post(base + "/provision", { title: "头像甲", harness: "mock" });
  const second = await (await post(base + "/provision", { title: "头像乙", harness: "mock" })).json();
  await page.goto("/");
  const openRoom = async () => {
    await page.getByRole("button", { name: /^协作室/ }).click();
    await page.getByRole("button", { name: room.title, exact: true }).click();
  };
  await openRoom();
  const firstMember = page.getByRole("button", { name: "查看 头像甲 的会话" });
  const secondMember = page.getByRole("button", { name: "查看 头像乙 的会话" });
  await expect(firstMember.locator("[data-avatar]")).toHaveAttribute("data-avatar", "robot");
  await expect(secondMember.locator("[data-avatar]")).toHaveAttribute("data-avatar", "compass");
  await page.getByRole("combobox", { name: "选择主 Agent" }).selectOption(second.id);
  await expect(secondMember.getByText("主 Agent", { exact: true })).toBeVisible();
  await secondMember.click();
  await page.getByText("更换头像", { exact: true }).click();
  const avatars = page.getByRole("group", { name: "选择 Agent 头像" });
  await avatars.getByRole("button", { name: "望远镜" }).click();
  await expect(avatars.getByRole("button", { name: "望远镜" })).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(410);

  await page.reload();
  await openRoom();
  await expect(page.getByRole("combobox", { name: "选择主 Agent" })).toHaveValue(second.id);
  await expect(secondMember.locator("[data-avatar]")).toHaveAttribute("data-avatar", "telescope");
  await page.getByLabel("协作任务").fill("请各自提交发现");
  await page.getByRole("button", { name: "开始任务", exact: true }).click();
  const timeline = page.getByRole("region", { name: "活动时间线" });
  await expect(timeline.locator(".event").filter({ hasText: "请各自提交发现" }).locator("[data-avatar]").first()).toHaveAttribute("data-avatar", "user");
  await expect(timeline.locator(".event").filter({ has: page.getByText("调度器", { exact: true }) }).locator("[data-avatar]").first()).toHaveAttribute("data-avatar", "scheduler");
  const leadReply = timeline.locator(".event").filter({ has: page.getByText("头像乙", { exact: true }) }).first();
  await expect(leadReply.locator("[data-avatar]")).toHaveAttribute("data-avatar", "telescope");
  await expect(leadReply.getByText("主 Agent", { exact: true })).toBeVisible();
  await expect(timeline.locator(".event").filter({ has: page.getByText("头像甲", { exact: true }) }).locator("[data-avatar]").first()).toHaveAttribute("data-avatar", "robot");
});

test("reconnects WebSocket and replays activity produced while offline", async ({ page }) => {
  await page.addInitScript(() => {
    let connection: WebSocket | undefined;
    window.WebSocket = new Proxy(window.WebSocket, {
      construct(target, args) {
        connection = Reflect.construct(target, args) as WebSocket;
        return connection;
      },
    });
    Object.defineProperty(window, "disconnectWorkshopSocket", { value: () => connection?.close() });
  });
  await page.goto("/");
  await expect(page.getByText("本地服务已连接")).toBeVisible();
  const state = await (await page.request.get("/api/state")).json();
  const created = await page.request.post("/api/sessions", {
    headers: { "X-Workshop": "1" }, data: { harness: "mock", title: "Reconnect session", cwd: state.cwd },
  });
  expect(created.ok()).toBe(true);
  const session = await created.json();
  await page.evaluate(() => Reflect.get(window, "disconnectWorkshopSocket")());
  await expect(page.getByText("正在连接本地服务")).toBeVisible();
  const admitted = await page.request.post(`/api/sessions/${encodeURIComponent(session.id)}/input`, {
    headers: { "X-Workshop": "1" }, data: { text: "while the socket was offline" },
  });
  expect(admitted.ok()).toBe(true);
  await expect(page.getByText("本地服务已连接")).toBeVisible();
  await page.getByRole("button", { name: "Reconnect session", exact: true }).click();
  await expect(page.getByText("while the socket was offline")).toBeVisible();
  await expect(page.getByText("模拟回复完成")).toBeVisible();
});

test("renders Markdown tables, fenced code and safe links in session messages", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("本地服务已连接")).toBeVisible();
  const state = await (await page.request.get("/api/state")).json();
  const response = await page.request.post("/api/sessions", {
    headers: { "X-Workshop": "1" }, data: { harness: "mock", title: "Markdown 验收", cwd: state.cwd },
  });
  expect(response.ok()).toBe(true);
  await page.reload();
  await page.getByRole("button", { name: "Markdown 验收", exact: true }).click();
  const message = [
    "## 标题", "", "| 字段 | 结果 |", "| --- | --- |", "| 校验 | 通过 |", "",
    "```js", "console.log('safe')", "```", "", "[文档](https://example.com)", "",
    "[危险链接](javascript:alert%281%29)", "", '<img src=x onerror="window.unsafeMarkdown=true">', "",
    "![无远端加载](https://example.com/beacon.png)",
  ].join("\n");
  await page.getByLabel("消息", { exact: true }).fill(message);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const timeline = page.getByRole("region", { name: "活动时间线" });
  await expect(timeline.getByRole("heading", { name: "标题" })).toBeVisible();
  await expect(timeline.getByRole("table")).toContainText("通过");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await timeline.getByRole("button", { name: "复制代码" }).click();
  await expect(timeline.getByText("已复制", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("console.log('safe')");
  await expect(timeline.getByRole("link", { name: "文档" })).toHaveAttribute("rel", "noopener noreferrer");
  await expect(timeline.getByRole("link", { name: "危险链接" })).toHaveCount(0);
  await expect(timeline.locator("img")).toHaveCount(0);
});

test("keeps independent drafts, traps modal focus, and preserves the reading position", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("本地服务已连接")).toBeVisible();
  const { cwd } = await (await page.request.get("/api/state")).json();
  const headers = { "X-Workshop": "1" };
  const post = (url: string, data: object) => page.request.post("/api" + url, { headers, data });
  const first = await (await post("/sessions", { harness: "mock", title: "阅读中的会话", cwd })).json();
  await post("/sessions", { harness: "mock", title: "另一个草稿", cwd });
  await post(`/sessions/${encodeURIComponent(first.id)}/input`, { text: Array.from({ length: 80 }, (_, index) => `第 ${index + 1} 行旧活动。`).join("\n\n") });
  await page.reload();

  const launcher = page.getByRole("button", { name: "新建会话", exact: true }).last();
  await launcher.click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByLabel("名称")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(modal.getByRole("button", { name: "创建会话" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(modal.getByLabel("名称")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(launcher).toBeFocused();

  await page.getByRole("button", { name: "阅读中的会话", exact: true }).click();
  const input = page.getByLabel("消息", { exact: true });
  await input.fill("这个草稿留在第一个会话");
  await page.getByRole("button", { name: "另一个草稿", exact: true }).click();
  await expect(input).toBeEmpty();
  await input.fill("第二个草稿");
  await page.reload();
  await page.getByRole("searchbox", { name: "筛选会话" }).fill("阅读中");
  await expect(page.getByRole("button", { name: "另一个草稿", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "阅读中的会话", exact: true }).click();
  await expect(input).toHaveValue("这个草稿留在第一个会话");
  const timeline = page.getByRole("region", { name: "活动时间线" });
  await expect(timeline.getByText("模拟回复完成")).toBeVisible();
  await timeline.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
  expect((await post(`/sessions/${encodeURIComponent(first.id)}/input`, { text: "阅读时到达的新活动" })).ok()).toBe(true);
  const jump = page.getByRole("button", { name: "有新活动 · 跳到最新" });
  await expect(jump).toBeVisible();
  expect(await timeline.evaluate(element => element.scrollTop)).toBeLessThan(10);
  await jump.click();
  await expect(jump).toHaveCount(0);
  expect(await timeline.evaluate(element => element.scrollTop)).toBeGreaterThan(200);
});

test("links review work to room actions and appends the verified Markdown conclusion", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("本地服务已连接")).toBeVisible();
  const { cwd } = await (await page.request.get("/api/state")).json();
  const post = (url: string, data: object) => page.request.post("/api" + url, { headers: { "X-Workshop": "1" }, data });
  const room = await (await post("/rooms", { title: "时间线结论验收", cwd })).json();
  const base = `/rooms/${room.id}`;
  const a = await (await post(base + "/provision", { title: "复核成员甲", harness: "mock" })).json();
  await post(base + "/provision", { title: "复核成员乙", harness: "mock" });
  await post(base + "/records", { kind: "assignment", text: "核对记录", owner: a.id });
  await post(base + "/artifacts", { member: a.id, path: "README.md", text: "共享 README" });
  await post(base + "/start", { mode: "manual", text: "见任务时间线" });
  await expect.poll(async () => {
    const status = await (await page.request.get("/api/state")).json();
    return status.roomReadiness[room.id].review;
  }).toEqual([]);
  await page.reload();
  let inboxAvailable = false;
  let boardAvailable = true;
  await page.route(`**/api${base}/inbox`, route => inboxAvailable
    ? route.continue() : route.fulfill({ status: 503, json: { error: "收件箱暂时不可用。" } }));
  await page.route(`**/api${base}/records`, route => boardAvailable
    ? route.continue() : route.fulfill({ status: 503, json: { error: "看板暂时不可用。" } }));
  await page.getByRole("button", { name: /^待处理/ }).click();
  const todos = page.getByRole("region", { name: "跨协作室待处理事项" });
  const roomTodos = todos.getByRole("article").filter({ has: page.getByRole("heading", { name: room.title, exact: true }) });
  await roomTodos.getByRole("button", { name: "复核任务" }).click();
  const review = page.getByRole("button", { name: "复核任务", exact: true });
  await expect(review).toBeFocused();
  await expect(page.getByRole("alert")).toContainText("收件箱暂时不可用");
  await expect(page.getByText("共享 README", { exact: true })).toBeVisible();
  inboxAvailable = true;
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  boardAvailable = false;
  await review.click();
  await expect(page.getByRole("alert")).toContainText("正在显示上次加载的内容");
  await expect(page.getByText("共享 README", { exact: true })).toBeVisible();
  boardAvailable = true;
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByText("请先完成 1 项分工")).toBeVisible();
  await expect(page.getByRole("button", { name: "验证此产物" })).toBeDisabled();
  await page.getByRole("button", { name: /^待处理/ }).click();
  await roomTodos.getByRole("button", { name: "完成分工 · 核对记录" }).click();
  const assignment = page.getByRole("button", { name: "完成分工", exact: true });
  await expect(assignment).toBeFocused();
  await assignment.click();
  await page.getByRole("button", { name: "验证此产物" }).click();
  await expect(page.getByText("SHA-256", { exact: true })).toBeVisible();
  await page.getByLabel("预期内容").fill("Agent Workshop");
  await page.getByLabel("最终结果").fill("**产物校验通过**");
  await page.getByRole("button", { name: "验证并完成" }).click();
  const timeline = page.getByRole("region", { name: "活动时间线" });
  const last = timeline.locator(".event").last();
  await expect(last.getByRole("heading", { name: "统一结论", exact: true })).toBeVisible();
  await expect(last.locator("strong")).toHaveText("产物校验通过");
  await expect(last.locator("time")).toHaveAttribute("datetime", /T/);
  await expect(timeline.getByText("模拟回复完成")).toHaveCount(0);
});
