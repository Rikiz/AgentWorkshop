import { test, expect } from "@playwright/test";

test("creates a session, streams a mock reply and replays the timeline on reload", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Local server connected")).toBeVisible();
  await page.getByRole("button", { name: "New session", exact: true }).last().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title").fill("Browser smoke session");
  await dialog.getByLabel("Harness").selectOption("mock");
  await dialog.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("heading", { name: "Browser smoke session" })).toBeVisible();
  await page.getByLabel("Message", { exact: true }).fill("hello from the browser");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Mock response complete")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Browser smoke session", exact: true }).click();
  await expect(page.getByText("Mock response complete")).toBeVisible();
});

test("provisions isolated room members and starts their task on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 410, height: 900 });
  await page.goto("/");
  await page.getByRole("button", { name: /^Rooms/ }).click();
  await page.getByRole("button", { name: "New room", exact: true }).last().click();
  await page.getByRole("dialog").getByLabel("Title").fill("Browser collaboration");
  await page.getByRole("button", { name: "Create room", exact: true }).click();

  for (const title of ["Test reviewer A", "Test reviewer B"]) {
    await page.getByRole("button", { name: "Provision member", exact: true }).click();
    await page.getByLabel("Member title").fill(title);
    await page.getByRole("combobox", { name: "Harness", exact: true }).selectOption("mock");
    await page.getByRole("button", { name: "Provision", exact: true }).click();
    await expect(page.getByRole("button", { name: title })).toBeVisible();
  }
  await page.getByLabel("Room task").fill("Compare two review results.");
  await page.getByRole("button", { name: "Start task", exact: true }).click();
  await expect(page.getByText("10 deliveries left")).toBeVisible();
  await expect(page.getByText("completed", { exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "Review result", exact: true }).click();
  await expect(page.getByRole("button", { name: "Verify artifact", exact: true })).toBeVisible();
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
  await expect(page.getByText("Local server connected")).toBeVisible();
  const state = await (await page.request.get("/api/state")).json();
  const created = await page.request.post("/api/sessions", {
    headers: { "X-Workshop": "1" }, data: { harness: "mock", title: "Reconnect session", cwd: state.cwd },
  });
  expect(created.ok()).toBe(true);
  const session = await created.json();
  await page.evaluate(() => Reflect.get(window, "disconnectWorkshopSocket")());
  await expect(page.getByText("Connecting to local server")).toBeVisible();
  const admitted = await page.request.post(`/api/sessions/${encodeURIComponent(session.id)}/input`, {
    headers: { "X-Workshop": "1" }, data: { text: "while the socket was offline" },
  });
  expect(admitted.ok()).toBe(true);
  await expect(page.getByText("Local server connected")).toBeVisible();
  await page.getByRole("button", { name: "Reconnect session", exact: true }).click();
  await expect(page.getByText("while the socket was offline")).toBeVisible();
  await expect(page.getByText("Mock response complete")).toBeVisible();
});
