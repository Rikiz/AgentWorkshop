import { randomUUID } from "node:crypto";
import type { AdapterEvent, Harness, NativeSession, TranscriptEntry } from "../../../packages/contracts/src/index.ts";

export type ManagedSession = NativeSession & { workspaceWrite?: boolean };
export type StoredInput = { text: string; at: string };
export type Emit = (event: AdapterEvent, sourceKey?: string) => void;
export type RoomToolConfig = { url: string; token: string };
export interface Adapter {
  readonly harness: Harness;
  list(): Promise<NativeSession[]>;
  create(input: { cwd: string; title: string; workspaceWrite?: boolean; roomTools?: RoomToolConfig; roomMember?: boolean }): Promise<NativeSession>;
  resume(session: ManagedSession): Promise<void>;
  history?(session: NativeSession): Promise<TranscriptEntry[]>;
  visibleTurnOutput?(session: NativeSession, input: StoredInput): Promise<string | undefined>;
  send(session: ManagedSession, text: string, emit: Emit): Promise<void>;
  interrupt(session: NativeSession): Promise<void>;
  stop?(session: NativeSession): Promise<boolean>;
  steer?(session: NativeSession, text: string): Promise<void>;
  close(): Promise<void>;
}

export class WorkshopError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export class MockAdapter implements Adapter {
  readonly harness = { id: "mock", name: "Mock", status: "mock", capabilities: ["list", "create", "resume", "stream", "interrupt"] } as const;
  private sessions = new Map<string, NativeSession>();
  private active = new Map<string, { timer: NodeJS.Timeout; emit: Emit }>();

  async list() { return [...this.sessions.values()]; }
  async create({ cwd, title }: { cwd: string; title: string }) {
    const session = { cwd, title, nativeId: randomUUID() };
    this.sessions.set(session.nativeId, session);
    return session;
  }
  async resume(session: NativeSession) { this.sessions.set(session.nativeId, session); }
  async send(session: NativeSession, text: string, emit: Emit) {
    const first = setTimeout(() => {
      emit({ kind: "tool", text: "已执行模拟工具" }, "tool");
      emit({ kind: "text", text: "模拟回复", mode: "delta" }, "text");
      emit({ kind: "text", text: "模拟回复", mode: "delta" }, "text");
      const timer = setTimeout(() => {
        this.active.delete(session.nativeId);
        if (text === "/fail") emit({ kind: "turn", state: "failed", text: "模拟执行失败。" });
        else if (text === "/disconnect") emit({ kind: "turn", state: "unknown", text: "模拟连接已断开。" });
        else if (text === "/timeout") emit({ kind: "turn", state: "unknown", text: "模拟任务超时。" });
        else {
          emit({ kind: "text", text: "模拟回复完成", mode: "final" }, "final");
          emit({ kind: "turn", state: "completed" });
        }
      }, 120);
      this.active.set(session.nativeId, { timer, emit });
    }, 30);
    this.active.set(session.nativeId, { timer: first, emit });
  }

  async interrupt(session: NativeSession) {
    const active = this.active.get(session.nativeId);
    if (!active) return;
    clearTimeout(active.timer);
    this.active.delete(session.nativeId);
    active.emit({ kind: "turn", state: "interrupted" });
  }

  async close() {
    for (const active of this.active.values()) clearTimeout(active.timer);
    this.active.clear();
  }
}
