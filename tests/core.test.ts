import { afterEach, describe, expect, it } from "vitest";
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
  const { server } = await createServer(":memory:", process.cwd());
  try {
    expect((await server.inject({ url: "/api/state", headers: { host: "127.0.0.1" } })).statusCode).toBe(200);
    expect((await server.inject({ url: "/api/state", headers: { host: "127.0.0.1", origin: "https://example.org" } })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: "/api/sessions", headers: { host: "127.0.0.1" }, payload: {} })).statusCode).toBe(403);
  } finally { await server.close(); }
});

it("blocks overlapping room directories, persists inbox entries and verifies a file", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-room-"));
  const { server, sessions, rooms } = await createServer(join(root, "db"), root);
  try {
    const room = rooms.create("Review");
    const one = await rooms.provision(room.id, "mock", "One", undefined, "http://127.0.0.1:4789");
    const two = await rooms.provision(room.id, "mock", "Two", undefined, "http://127.0.0.1:4789");
    const overlap = await sessions.create("mock", "Overlap", one.cwd);
    expect(() => rooms.attach(room.id, overlap.id)).toThrow("non-overlapping");
    const assignment = rooms.addRecord(room.id, "assignment", "Check locally", one.id);
    rooms.addRecord(room.id, "decision", "Require a written result.");
    rooms.start(room.id, "Check the answer.");
    const queued = rooms.message(room.id, one.id, two.id, "verified", "wake");
    const held = rooms.message(room.id, two.id, one.id, "read later", "manual");
    expect(rooms.inbox(room.id).find(message => message.id === queued.id)?.status).toBe("pending");
    expect(() => rooms.detach(room.id, one.id)).toThrow("frozen");
    await expect.poll(() => rooms.inbox(room.id).find(message => message.id === queued.id)?.status).toBe("accepted");
    expect(rooms.inbox(room.id).find(message => message.id === held.id)?.status).toBe("pending");
    await expect.poll(() => sessions.get(two.id).state).toBe("completed");
    rooms.review(room.id);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(one.cwd, "verification.txt"), "fixture verified");
    await expect(rooms.finalize(room.id, "result", { member: one.id, path: "verification.txt", expected: "incorrect" })).rejects.toThrow("did not match");
    await expect(rooms.finalize(room.id, "result", { member: one.id, path: "verification.txt", expected: "verified" })).rejects.toThrow("remaining assignments");
    await expect(rooms.shareArtifact(room.id, one.id, "../../db", "Outside directory")).rejects.toThrow("member directory");
    const artifact = await rooms.shareArtifact(room.id, one.id, "verification.txt", "Verification output");
    expect(artifact).toMatchObject({ kind: "artifact", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    rooms.closeAssignment(room.id, assignment.id);
    const result = await rooms.finalize(room.id, "result", { member: one.id, path: "verification.txt", expected: "verified" });
    expect(result.phase).toBe("complete");
  } finally {
    await server.close();
    await rm(root, { force: true, recursive: true });
  }
});
