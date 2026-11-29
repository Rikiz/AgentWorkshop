import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { workspacePath } from "./workspace.ts";
import type { Session, NativeSession } from "../../../packages/contracts/src/index.ts";
import { type Adapter, type RoomToolConfig, type StoredInput, WorkshopError } from "./adapter.ts";
import { safeText, Store } from "./store.ts";

export class SessionManager {
  private operations = new Map<string, Promise<void>>();
  private stopping = new Set<string>();
  constructor(private store: Store, public adapters: Map<string, Adapter>) {}

  get(id: string) {
    const session = this.store.session(id);
    if (!session) throw new WorkshopError(404, "找不到该会话。");
    return session;
  }

  private adapter(harness: string) {
    const adapter = this.adapters.get(harness);
    if (!adapter) throw new WorkshopError(409, "这个 Agent 的接口当前不可用。");
    return adapter;
  }

  private record(harness: string, native: NativeSession, owned: boolean, workspaceWrite?: boolean, roomTools?: boolean) {
    const id = `${harness}:${native.nativeId}`;
    const old = this.store.session(id);
    if (old) return old;
    const session: Session = { ...native, title: safeText(native.title), id, harness, owned, workspaceWrite, roomTools, state: "idle" };
    this.store.saveSession(session);
    return session;
  }

  async discover(harness: string) {
    const rows = await this.adapter(harness).list();
    return rows.map(row => this.record(harness, row, false));
  }

  async create(harness: string, title: string, cwd: string, roomTools?: RoomToolConfig, workspaceWrite?: boolean, roomMember?: boolean) {
    const path = await workspacePath(cwd);
    const adapter = this.adapter(harness);
    if (workspaceWrite && !adapter.harness.capabilities.includes("workspaceWrite")) {
      throw new WorkshopError(409, "这个 Agent 不支持受管工作树写入。");
    }
    const native = await adapter.create({ title: safeText(title), cwd: path, roomTools, workspaceWrite, roomMember });
    if (relative(path, await workspacePath(native.cwd)) !== "") throw new WorkshopError(409, "Agent 返回的工作目录与所选目录不符。");
    return this.record(harness, { ...native, cwd: path }, true, workspaceWrite, native.roomTools ?? !!roomTools);
  }

  private async exclusive<T>(id: string, work: (session: Session, adapter: Adapter) => Promise<T>) {
    const session = this.get(id);
    if (!session.owned) throw new WorkshopError(409, "发现的外部会话为只读。");
    if (this.operations.has(id) || this.stopping.has(id)) throw new WorkshopError(409, "会话正在处理另一项操作。");
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    this.operations.set(id, promise);
    try { return await work(session, this.adapter(session.harness)); }
    finally { this.operations.delete(id); resolve(); }
  }

  async history(id: string) {
    const session = this.get(id);
    const adapter = this.adapter(session.harness);
    if (!adapter.history) throw new WorkshopError(409, "这个 Agent 无法读取原生记录。");
    return (await adapter.history(session)).map(entry => ({ ...entry, text: safeText(entry.text).slice(0, 24_000) }));
  }

  async visibleTurnOutput(id: string, input: StoredInput) {
    const session = this.get(id);
    const adapter = this.adapter(session.harness);
    const text = await adapter.visibleTurnOutput?.(session, input);
    return text ? safeText(text).slice(0, 64_000) : undefined;
  }

  async resume(id: string) {
    return this.exclusive(id, async (session, adapter) => {
      if (session.state === "running") throw new WorkshopError(409, "该会话正在执行。");
      await adapter.resume(session);
      this.store.transaction(() => {
        this.store.saveSession({ ...session, state: "idle" });
        this.store.append({ scope: id, kind: "turn", state: "idle", text: "会话已恢复。" });
      });
    });
  }

  async send(id: string, text: string, source = "user", deliveryId?: string, readOnly = false) {
    return this.exclusive(id, async (session, adapter) => {
      if (["running", "unknown"].includes(session.state)) throw new WorkshopError(409, "请先处理当前任务，再发送消息。");
      const turn = randomUUID();
      this.store.transaction(() => {
        this.store.saveSession({ ...session, state: "running" });
        this.store.append({ scope: id, kind: "input", text, source, deliveryId });
        this.store.append({ scope: id, kind: "turn", state: "running", deliveryId });
      });
      let terminal = false;
      let fragment = "";
      let elided = false;
      const deltaKeys = new Set<string>();
      const flush = (finished = false) => {
        if (elided) return;
        const boundary = finished ? fragment.length : (fragment.match(/^[\s\S]*\s/)?.[0].length ?? 0);
        let end = boundary;
        if (!finished) {
          const header = fragment.lastIndexOf("-----BEGIN");
          if (header >= 0 && !fragment.slice(header).includes("-----END")) end = Math.min(end, header);
          const bearer = fragment.slice(0, end).match(/\bBearer\s*$/i);
          if (bearer?.index !== undefined) end = bearer.index;
        }
        if (end) {
          this.store.append({ scope: id, kind: "text", source: id, mode: "delta", deliveryId, text: fragment.slice(0, end) });
          fragment = fragment.slice(end);
        }
        if (fragment.length > 64_000) {
          fragment = "";
          elided = true;
        }
      };
      try {
        await adapter.send(readOnly ? { ...session, workspaceWrite: false } : session, text, (event, key) => {
          if (terminal) return;
          if (event.kind === "text" && event.mode === "delta") {
            if (key && deltaKeys.has(key)) return;
            if (key && deltaKeys.size < 50_000) deltaKeys.add(key);
            if (!elided) {
              fragment += event.text;
              flush();
            }
            return;
          }
          flush(true);
          elided = false;
          const draft = { ...event, deliveryId, source: event.kind === "text" || event.kind === "tool" ? id : undefined, scope: id, key: key ? `${turn}:${key}` : undefined };
          if (event.kind === "turn") {
            terminal = true;
            this.store.transaction(() => {
              this.store.saveSession({ ...session, state: event.state });
              this.store.append(draft);
            });
          } else this.store.append(draft);
        });
      } catch (error) {
        if (!terminal) {
          terminal = true;
          this.store.transaction(() => {
            this.store.saveSession({ ...session, state: "unknown" });
            this.store.append({ scope: id, kind: "turn", state: "unknown", deliveryId, text: "Agent 未确认接收。" });
          });
        }
        throw error;
      }
    });
  }

  async interrupt(id: string) {
    return this.exclusive(id, async (session, adapter) => {
      if (session.state !== "running") throw new WorkshopError(409, "没有正在执行的受管任务。");
      await adapter.interrupt(session);
    });
  }

  async stop(id: string) {
    this.stopping.add(id);
    try {
      await this.operations.get(id);
      const session = this.get(id);
      if (!session.owned) return;
      const adapter = this.adapter(session.harness);
      if (await adapter.stop?.(session)) return;
      if (session.state !== "running" && session.state !== "unknown") return;
      await adapter.interrupt(session);
      for (let attempt = 0; attempt < 40; attempt++) {
        if (!["running", "unknown"].includes(this.get(id).state)) return;
        await wait(125);
      }
      throw new WorkshopError(502, "未收到该会话的终止状态。");
    } finally {
      this.stopping.delete(id);
    }
  }

  async steer(id: string, text: string, source = "room") {
    return this.exclusive(id, async (session, adapter) => {
      if (session.state !== "running" || !adapter.steer) throw new WorkshopError(409, "当前任务无法追加消息。");
      await adapter.steer(session, text);
      this.store.append({ scope: id, kind: "input", text, source });
    });
  }
}
