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
  await page.getByRole("button", { name: "开始任务", exact: true }).click();
  await expect(page.getByText("10 次投递剩余")).toBeVisible();
  await expect(page.getByText("已完成", { exact: true })).toHaveCount(2);
  const timeline = page.getByRole("region", { name: "活动时间线" });
  await expect(timeline.getByText("请比较两份复核结果 ✅")).toBeVisible();
  await expect(timeline.getByText("用户", { exact: true })).toBeVisible();
  await expect(timeline.getByText("Test reviewer A", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "查看 Test reviewer A 的会话" }).click();
  await expect(page.getByRole("heading", { name: "Test reviewer A" })).toBeVisible();
  await expect(timeline.getByText("模拟回复完成")).toBeVisible();
  await page.getByRole("button", { name: "返回协作室" }).click();
  await page.getByRole("button", { name: "停止协作室" }).click();
  await expect(page.getByText("已停止", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "复核任务", exact: true }).click();
  await expect(page.getByRole("button", { name: "验证产物", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(410);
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
