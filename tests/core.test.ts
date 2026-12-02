import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAdapter } from "../apps/server/src/adapter.ts";
import { SessionManager } from "../apps/server/src/sessions.ts";
import { Store } from "../apps/server/src/store.ts";
import { createServer } from "../apps/server/src/http.ts";

describe("persistence", () => {
  it("publishes committed events once and replays after reopening", async () => {
    const root = await mkdtemp(join(tmpdir(), "workshop-store-"));
    const file = join(root, "db");
    const store = new Store(file);
    const published: number[] = [];
    store.subscribe(event => published.push(event.seq));
    store.transaction(() => {
      store.append({ scope: "one", kind: "tool", key: "a" });
      store.append({ scope: "one", kind: "tool", key: "a" });
      expect(published).toEqual([]);
    });
    expect(published).toEqual([1]);
    expect(() => store.transaction(() => {
      store.append({ scope: "one", kind: "tool" });
      throw new Error("test rollback");
    })).toThrow("test rollback");
    expect(published).toEqual([1]);
    store.close();
    const replay = new Store(file);
    expect(replay.events(0, "one")).toHaveLength(1);
    replay.close();
    await rm(root, { recursive: true, force: true });
  });
});

describe("mock session", () => {
  const store = new Store(":memory:");
  const mock = new MockAdapter();
  const manager = new SessionManager(store, new Map([["mock", mock]]));
  afterEach(async () => mock.close());

  it.each([["hello","completed"],["/fail","failed"],["/timeout","unknown"],["/disconnect","unknown"]] as const)(
    "handles %s with state %s", async (text, state) => {
      const session = await manager.create("mock", text, process.cwd());
      await manager.send(session.id, text);
      await expect(manager.send(session.id, "second")).rejects.toThrow();
      await expect.poll(() => manager.get(session.id).state).toBe(state);
      const events = store.events(0, session.id);
      expect(events.filter(e => e.kind === "text" && e.mode === "delta")).toHaveLength(1);
      expect(events.some(e => e.kind === "tool")).toBe(true);
    },
  );
  it("interrupts a managed turn", async () => {
    const session = await manager.create("mock", "interrupt", process.cwd());
    await manager.send(session.id, "test");
    await manager.interrupt(session.id);
    expect(manager.get(session.id).state).toBe("interrupted");
  });
});

it("blocks cross-origin and browser form writes", async () => {
  const { server } = await createServer(":memory:", process.cwd(), { scanNative: false });
  try {
    expect((await server.inject({ url: "/api/state", headers: { host: "127.0.0.1" } })).statusCode).toBe(200);
    expect((await server.inject({ url: "/api/state", headers: { host: "127.0.0.1", origin: "https://example.org" } })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: "/api/sessions", headers: { host: "127.0.0.1" }, payload: {} })).statusCode).toBe(403);
  } finally { await server.close(); }
});

it("shares a workspace, preserves Unicode, and persists and verifies artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-room-"));
  const { server, sessions, rooms, store } = await createServer(join(root, "db"), root, { scanNative: false });
  try {
    const room = await rooms.create("Review", root);
    const one = await rooms.provision(room.id, "mock", "One", "http://127.0.0.1:4789");
    const two = await rooms.provision(room.id, "mock", "Two", "http://127.0.0.1:4789");
    expect(one.cwd).toBe(two.cwd);
    const same = await sessions.create("mock", "Same", one.cwd);
    expect(rooms.attach(room.id, same.id).members).toContain(same.id);
    expect(rooms.setLead(room.id, same.id).preferredLead).toBe(same.id);
    rooms.detach(room.id, same.id);
    expect(rooms.get(room.id).preferredLead).toBeUndefined();
    const different = await sessions.create("mock", "Different", process.cwd());
    expect(() => rooms.attach(room.id, different.id)).toThrow("协作室目录");
    expect(() => rooms.setLead(room.id, different.id)).toThrow("找不到该协作室成员");
    const assignment = rooms.addRecord(room.id, "assignment", "Check locally", one.id);
    rooms.addRecord(room.id, "decision", "Require a written result.");
    rooms.start(room.id, "请检查计算结果 ✅", "manual");
    const queued = rooms.message(room.id, one.id, two.id, "验算得到十六 ✅", "wake");
    expect(queued.text).toBe("验算得到十六 ✅");
    const held = rooms.message(room.id, two.id, one.id, "read later", "manual");
    expect(rooms.inbox(room.id).find(message => message.id === queued.id)?.status).toBe("pending");
    expect(() => rooms.detach(room.id, one.id)).toThrow("无法解除关联");
    await expect.poll(() => rooms.inbox(room.id).find(message => message.id === queued.id)?.status).toBe("accepted");
    expect(rooms.inbox(room.id).find(message => message.id === held.id)?.status).toBe("pending");
    expect(rooms.readInbox(room.id, one.id).find(message => message.id === held.id)?.readAt).toBeTruthy();
    expect(() => rooms.acknowledge(room.id, two.id, held.id)).toThrow("找不到");
    expect(rooms.acknowledge(room.id, one.id, held.id).acknowledgedAt).toBeTruthy();
    await expect.poll(() => sessions.get(two.id).state).toBe("completed");
    expect(store.events(0, room.id).some(event => event.source === "user" && event.text === "请检查计算结果 ✅")).toBe(true);
    expect(store.events(0, room.id).some(event => event.source === one.id && event.text === "已回复协作任务或同伴消息。")).toBe(true);
    expect(store.events(0, one.id).some(event => event.kind === "text" && event.mode === "final")).toBe(true);
    expect(store.events(0, room.id).some(event => event.kind === "text")).toBe(false);
    expect(store.events(0, two.id).some(event => event.kind === "input" && event.text?.includes("验算得到十六 ✅"))).toBe(true);
    const previous = store.events(0, room.id);
    await sessions.send(one.id, "成员的独立对话");
    await expect.poll(() => sessions.get(one.id).state).toBe("completed");
    expect(store.events(0, room.id)).toEqual(previous);
    expect(store.events(0, one.id).some(event => event.kind === "input" && event.text === "成员的独立对话")).toBe(true);
    rooms.review(room.id);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(one.cwd, "verification.txt"), "fixture verified");
    await expect(rooms.finalize(room.id, "result", { member: one.id, path: "verification.txt", expected: "incorrect" })).rejects.toThrow("预期内容");
    await expect(rooms.finalize(room.id, "result", { member: one.id, path: "verification.txt", expected: "verified" })).rejects.toThrow("分工");
    await expect(rooms.shareArtifact(room.id, one.id, "../../db", "Outside directory")).rejects.toThrow("成员目录");
    const artifact = await rooms.shareArtifact(room.id, one.id, "verification.txt", "Verification output");
    expect(artifact).toMatchObject({ kind: "artifact", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    rooms.closeAssignment(room.id, assignment.id);
    await expect(rooms.finalize(room.id, "result", { member: one.id, path: "verification.txt", expected: "verified", sha256: "0".repeat(64) }))
      .rejects.toThrow("产物内容已变化");
    const result = await rooms.finalize(room.id, "result", { member: one.id, path: "verification.txt", expected: "verified" });
    expect(result.phase).toBe("complete");
    expect(store.events(0, room.id).at(-1)).toMatchObject({ kind: "conclusion", conclusion: { state: "final", text: "result" } });
  } finally {
    await server.close();
    await rm(root, { force: true, recursive: true });
  }
});

it("clones a room into independent sessions with an empty task and board", async () => {
  const { server, rooms, sessions } = await createServer(":memory:", process.cwd(), { scanNative: false });
  const origin = "http://127.0.0.1";
  try {
    const source = await rooms.create("源协作室", process.cwd());
    const one = await rooms.provision(source.id, "mock", "一号", origin);
    const two = await rooms.provision(source.id, "mock", "二号", origin);
    rooms.setLead(source.id, two.id);
    rooms.addRecord(source.id, "decision", "源协作室的决策");
    rooms.start(source.id, "源协作室的任务", "manual");

    const response = await server.inject({
      method: "POST", url: `/api/rooms/${source.id}/clone`,
      headers: { host: "127.0.0.1", "x-workshop": "1" }, payload: { title: "下一项任务" },
    });
    expect(response.statusCode).toBe(200);
    const { room, failedMembers } = response.json();
    expect(failedMembers).toEqual([]);
    expect(room).toMatchObject({ cwd: source.cwd, title: "下一项任务", phase: "draft", snapshot: [], remaining: 12 });
    expect(room.id).not.toBe(source.id);
    expect(room.task).toBeUndefined();
    expect(rooms.inbox(room.id)).toEqual([]);
    expect(rooms.records(room.id)).toEqual([]);
    expect(room.members).toHaveLength(2);
    expect(room.members).not.toContain(one.id);
    expect(room.members).not.toContain(two.id);
    expect(room.members.map((id: string) => sessions.get(id).title)).toEqual(["一号", "二号"]);
    expect(room.preferredLead).toBe(room.members[1]);
    rooms.start(room.id, "下一项独立任务", "manual");
    await rooms.stop(room.id);
    expect(rooms.get(source.id).phase).toBe("active");
    expect(rooms.get(source.id).task).toBe("源协作室的任务");
    await expect.poll(() => sessions.get(one.id).state).toBe("completed");
  } finally { await server.close(); }
});

it("gives writable cloned members fresh Git worktrees", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-clone-"));
  const repo = join(root, "repo");
  const { server, rooms, sessions } = await createServer(join(root, "db"), root, { scanNative: false });
  const runGit = (args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const origin = "http://127.0.0.1";
  try {
    runGit(["init", "--template=", repo]);
    runGit(["-C", repo, "-c", "user.name=Workshop", "-c", "user.email=workshop@example.invalid",
      "-c", "core.hooksPath=disabled-hooks", "commit", "--allow-empty", "--no-gpg-sign", "-m", "fixture"]);
    const adapter = new MockAdapter();
    sessions.adapters.set("mock", Object.assign(adapter, {
      harness: { ...adapter.harness, capabilities: [...adapter.harness.capabilities, "workspaceWrite" as const] },
    }));
    const source = await rooms.create("可写协作室", repo);
    const writer = await rooms.provision(source.id, "mock", "实现者", origin, true);
    const { room, failedMembers } = await rooms.clone(source.id, "副本", origin);
    expect(failedMembers).toEqual([]);
    const cloned = sessions.get(room.members[0]);
    expect(cloned.workspaceWrite).toBe(true);
    expect(cloned.cwd).not.toBe(source.cwd);
    expect(cloned.cwd).not.toBe(writer.cwd);
    expect(runGit(["-C", cloned.cwd, "rev-parse", "HEAD"])).toBe(runGit(["-C", writer.cwd, "rev-parse", "HEAD"]));
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps successful members when a clone encounters a provisioning failure", async () => {
  const { server, rooms, sessions } = await createServer(":memory:", process.cwd(), { scanNative: false });
  const origin = "http://127.0.0.1";
  try {
    const source = await rooms.create("源协作室", process.cwd());
    const one = await rooms.provision(source.id, "mock", "一号", origin);
    await rooms.provision(source.id, "mock", "二号", origin);
    rooms.setLead(source.id, one.id);
    vi.spyOn(sessions.adapters.get("mock")!, "create").mockRejectedValueOnce(new Error("失败"));
    const { room, failedMembers } = await rooms.clone(source.id, "副本", origin);
    expect(failedMembers).toEqual(["一号"]);
    expect(room.members).toHaveLength(1);
    expect(room.preferredLead).toBeUndefined();
    await rooms.provision(room.id, "mock", "一号", origin);
    expect(rooms.readiness(rooms.get(room.id)).start).toEqual([]);
  } finally { await server.close(); }
});

it("stops member turns, cancels undelivered messages, and keeps other sessions running", async () => {
  const { server, sessions, rooms } = await createServer(":memory:", process.cwd(), { scanNative: false });
  try {
    const room = await rooms.create("全体停止", process.cwd());
    const origin = "http://127.0.0.1:4789";
    const a = await rooms.provision(room.id, "mock", "甲", origin);
    const b = await rooms.provision(room.id, "mock", "乙", origin);
    const outside = await sessions.create("mock", "独立会话", process.cwd());
    await sessions.send(outside.id, "继续执行");
    rooms.start(room.id, "计算", "manual");
    const held = rooms.message(room.id, a.id, b.id, "待投递", "manual");
    const stopped = await rooms.stop(room.id);
    expect(stopped.phase).toBe("stopped");
    expect([a.id, b.id].map(id => sessions.get(id).state)).toEqual(["interrupted", "interrupted"]);
    expect(rooms.inbox(room.id).find(message => message.id === held.id)?.status).toBe("cancelled");
    expect(sessions.get(outside.id).state).toBe("running");
  } finally { await server.close(); }
});

it("persists a partial stop and retries only the unconfirmed member", async () => {
  const { server, sessions, rooms } = await createServer(":memory:", process.cwd(), { scanNative: false });
  try {
    const room = await rooms.create("逐个重试停止", process.cwd());
    const origin = "http://127.0.0.1:4789";
    const a = await rooms.provision(room.id, "mock", "甲", origin);
    const b = await rooms.provision(room.id, "mock", "乙", origin);
    rooms.start(room.id, "准备复核", "manual");
    const stop = sessions.stop.bind(sessions);
    const attempt = vi.spyOn(sessions, "stop").mockImplementationOnce(async () => { throw new Error("停止待确认"); });
    expect(await rooms.stop(room.id)).toMatchObject({ phase: "stopping", stopFailures: [a.id] });
    expect(attempt.mock.calls).toEqual([[a.id], [b.id]]);
    expect(rooms.readiness(rooms.get(room.id)).review).not.toHaveLength(0);
    attempt.mockClear().mockImplementation(stop);
    expect(await rooms.stop(room.id, a.id)).toMatchObject({ phase: "stopped" });
    expect(attempt.mock.calls).toEqual([[a.id]]);
    expect(rooms.readiness(rooms.get(room.id)).review).toEqual([]);
  } finally { await server.close(); }
});

it("validates filesystem paths and rejects malformed UTF-8 input", async () => {
  const { server } = await createServer(":memory:", process.cwd(), { scanNative: false });
  const headers = { host: "127.0.0.1", "x-workshop": "1", "content-type": "application/json; charset=utf-8" };
  try {
    const invalid = await server.inject({ method: "POST", url: "/api/workspaces/validate", headers, payload: { cwd: "relative" } });
    expect(invalid.statusCode).toBe(400);
    const browsing = await server.inject({ method: "POST", url: "/api/workspaces/browse", headers, payload: { cwd: process.cwd() } });
    expect(browsing.json().directories).toContainEqual(expect.objectContaining({ name: "apps" }));
    const malformed = Buffer.concat([Buffer.from('{"title":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]);
    const response = await server.inject({ method: "POST", url: "/api/rooms", headers, payload: malformed });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain("UTF-8");
  } finally { await server.close(); }
});
