import { expect, it, vi } from "vitest";
import { createServer } from "../apps/server/src/http.ts";
import { MockAdapter, type Emit } from "../apps/server/src/adapter.ts";
import { TurnWatchdog } from "../apps/server/src/native/turn-watchdog.ts";
import type { NativeSession } from "../packages/contracts/src/index.ts";
import { roomTimeline } from "../apps/web/src/room-timeline.ts";

class ReviewFixture extends MockAdapter {
  reviewCalls = 0;
  constructor(private obstruct = false) { super(); }

  override async send(session: NativeSession, text: string, emit: Emit) {
    let result: string;
    if (text.includes("peerFindings")) {
      this.reviewCalls++;
      expect(text).toContain(session.title === "甲" ? "乙的证据" : "甲的证据");
      result = this.obstruct || this.reviewCalls === 1 ? "WORKSHOP_REVIEW: REVISE\n需要保留证据。" : "WORKSHOP_REVIEW: ACCEPT\n已交叉验证同伴证据。";
    } else if (text.includes("唯一一轮修订")) result = session.title + "的证据（已修订）";
    else if (text.includes("唯一一份最终 Markdown")) result = "## 统一结论\n\n甲和乙均验证了结果。";
    else result = session.title + "的证据";
    emit({ kind: "text", mode: "final", text: result });
    emit({ kind: "turn", state: "completed" });
  }
}

for (const obstruct of [false, true]) {
  it(obstruct ? "preserves disagreement after the one revision limit" : "exchanges both findings, revises once and persists exactly one conclusion", async () => {
    const { server, rooms, sessions, store } = await createServer(":memory:", process.cwd(), { scanNative: false });
    const fixture = new ReviewFixture(obstruct);
    sessions.adapters.set("mock", fixture);
    try {
      const room = await rooms.create("交叉复核", process.cwd());
      const first = await rooms.provision(room.id, "mock", "甲", "http://127.0.0.1:4789");
      const second = await rooms.provision(room.id, "mock", "乙", "http://127.0.0.1:4789");
      if (!obstruct) rooms.setLead(room.id, second.id);
      const lead = obstruct ? first.id : second.id;
      expect(rooms.start(room.id, "请分别复核证据").workflow?.lead).toBe(lead);
      expect(() => rooms.setLead(room.id, first.id)).toThrow("请在开始任务前选择主 Agent");
      if (obstruct) {
        await expect.poll(() => rooms.get(room.id).workflow?.blocked).toContain("一轮修订");
        expect(rooms.get(room.id).result).toBeUndefined();
        expect(rooms.get(room.id).workflow?.reviews).toMatchObject(expect.any(Object));
      } else {
        await expect.poll(() => rooms.get(room.id).phase).toBe("complete");
        expect(rooms.get(room.id).result).toContain("甲和乙均验证");
        expect(store.events(0, room.id).filter(event => event.text?.includes("生成统一结论"))).toHaveLength(1);
        expect(store.events(0, room.id).at(-1)).toMatchObject({ kind: "conclusion", conclusion: { state: "final" } });
        expect(rooms.inbox(room.id).filter(job => job.checkpoint === "summary").map(job => job.to)).toEqual([lead]);
      }
      expect(rooms.inbox(room.id).filter(job => job.checkpoint === "revision").map(job => job.to)).toEqual([lead]);
      expect(fixture.reviewCalls).toBe(4);
    } finally { await server.close(); }
  });
}

it("keeps an active turn beyond the inactivity timeout and enforces the overall deadline", async () => {
  vi.useFakeTimers();
  try {
    const probe = vi.fn(async () => "active" as const);
    const stop = vi.fn(async () => undefined);
    const unresolved = vi.fn();
    new TurnWatchdog(probe, stop, unresolved, 300_000, 1_800_000);
    await vi.advanceTimersByTimeAsync(1_799_000);
    expect(probe).toHaveBeenCalled();
    expect(unresolved).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stop).toHaveBeenCalledOnce();
    expect(unresolved).toHaveBeenCalledWith(expect.stringContaining("总时限"));
  } finally { vi.useRealTimers(); }
});

it("places an existing room conclusion at its saved activity timestamp and omits copied session replies", () => {
  const room = { id: "room", title: "已有协作室", phase: "complete", result: "最终报告", members: ["codex"], snapshot: ["codex"], remaining: 2 } as const;
  const at = "2026-11-28T13:35:04.000Z";
  const events = roomTimeline([
    { seq: 1, at, scope: room.id, kind: "task", source: "user", text: "任务" },
    { seq: 2, at, scope: room.id, kind: "text", source: "codex", text: "旧版复制的回复" },
    { seq: 3, at, scope: room.id, kind: "message", source: "codex", text: "发给同伴的消息" },
    { seq: 4, at, scope: room.id, kind: "task", text: "已完成交叉复核并生成统一结论。" },
  ], { ...room, members: [...room.members], snapshot: [...room.snapshot] });
  expect(events.map(event => event.seq)).toEqual([1, 3, 4]);
  expect(events.at(-1)).toMatchObject({ at, conclusion: { state: "final", text: "最终报告" } });
});

it("resets the inactivity clock when the native turn is still producing progress", async () => {
  vi.useFakeTimers();
  try {
    const probe = vi.fn(async () => "inactive" as const);
    const unresolved = vi.fn();
    const watchdog = new TurnWatchdog(probe, async () => undefined, unresolved);
    for (let count = 0; count < 4; count++) {
      await vi.advanceTimersByTimeAsync(299_000);
      watchdog.touch();
    }
    expect(probe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(probe).toHaveBeenCalledOnce();
    expect(unresolved).toHaveBeenCalledWith(expect.stringContaining("Agent 已空闲"));
  } finally { vi.useRealTimers(); }
});

it("recovers an old room without resending the already completed member's task", async () => {
  class LegacyFixture extends ReviewFixture {
    override async send(session: NativeSession, text: string, emit: Emit) {
      if (session.title === "乙" && text.includes("Your member ID:")) {
        emit({ kind: "turn", state: "unknown", text: "旧版固定时限。" });
        return;
      }
      return super.send(session, text, emit);
    }
  }
  const { server, rooms, sessions } = await createServer(":memory:", process.cwd(), { scanNative: false });
  sessions.adapters.set("mock", new LegacyFixture());
  try {
    const room = await rooms.create("旧任务恢复", process.cwd());
    const one = await rooms.provision(room.id, "mock", "甲", "http://127.0.0.1:4789");
    const two = await rooms.provision(room.id, "mock", "乙", "http://127.0.0.1:4789");
    rooms.start(room.id, "继续复核", "manual");
    await expect.poll(() => sessions.get(one.id).state).toBe("completed");
    await expect.poll(() => sessions.get(two.id).state).toBe("unknown");
    await rooms.recover(room.id);
    await expect.poll(() => rooms.get(room.id).phase).toBe("complete");
    expect(rooms.inbox(room.id).filter(message => message.checkpoint === "findings").map(message => message.to)).toEqual([two.id]);
  } finally { await server.close(); }
});

it("keeps a code-task conclusion as a draft until artifact verification", async () => {
  const { server, rooms, sessions } = await createServer(":memory:", process.cwd(), { scanNative: false });
  sessions.adapters.set("mock", new ReviewFixture());
  try {
    const room = await rooms.create("代码任务", process.cwd());
    await rooms.provision(room.id, "mock", "甲", "http://127.0.0.1:4789");
    await rooms.provision(room.id, "mock", "乙", "http://127.0.0.1:4789");
    rooms.start(room.id, "复核代码改动", "code");
    await expect.poll(() => rooms.get(room.id).phase).toBe("review");
    expect(rooms.get(room.id).workflow?.draft).toContain("甲和乙均验证");
    expect(rooms.get(room.id).result).toBeUndefined();
  } finally { await server.close(); }
});

it("restores an earlier public report after a recovery turn finishes with no visible text", async () => {
  class ReasoningOnlyFixture extends ReviewFixture {
    reportsAvailable = false;
    recoveryTurns = 0;
    async visibleTurnOutput(_session: NativeSession, input: { text: string; at: string }) {
      if (this.reportsAvailable && input.text.includes("Your member ID:")) return "乙的证据（原生历史）";
    }
    override async send(session: NativeSession, text: string, emit: Emit) {
      if (session.title === "乙" && text.includes("Your member ID:")) {
        emit({ kind: "turn", state: "unknown" });
        return;
      }
      if (session.title === "乙" && text.includes("提交简短的可见 Markdown")) {
        this.recoveryTurns++;
        emit({ kind: "turn", state: "completed", text: "本轮没有可见的助手回复。" });
        return;
      }
      return super.send(session, text, emit);
    }
  }
  const { server, rooms, sessions, store } = await createServer(":memory:", process.cwd(), { scanNative: false });
  const fixture = new ReasoningOnlyFixture();
  sessions.adapters.set("mock", fixture);
  try {
    const room = await rooms.create("恢复原始报告", process.cwd());
    await rooms.provision(room.id, "mock", "甲", "http://127.0.0.1:4789");
    const two = await rooms.provision(room.id, "mock", "乙", "http://127.0.0.1:4789");
    rooms.start(room.id, "复核原始证据", "manual");
    await expect.poll(() => sessions.get(two.id).state).toBe("unknown");
    await rooms.recover(room.id, "code");
    await expect.poll(() => rooms.get(room.id).workflow?.blocked).toContain("没有可见答复");
    fixture.reportsAvailable = true;
    await rooms.recover(room.id, "analysis");
    await expect.poll(() => rooms.get(room.id).phase).toBe("complete");
    expect(rooms.get(room.id).workflow?.findings[two.id]).toBe("乙的证据（原生历史）");
    expect(rooms.get(room.id).workflow?.mode).toBe("analysis");
    expect(fixture.recoveryTurns).toBe(1);
    expect(store.events(0, room.id).some(event => event.text?.includes("原始调查报告"))).toBe(true);
  } finally { await server.close(); }
});
