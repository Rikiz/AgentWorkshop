import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { Harness, NativeSession, TranscriptEntry } from "../../../../packages/contracts/src/index.ts";
import { WorkshopError, type Adapter, type Emit, type ManagedSession, type RoomToolConfig } from "../adapter.ts";

const threadSchema = z.object({
  id: z.string(), cwd: z.string(), name: z.string().nullish(), preview: z.string().optional(),
  status: z.object({ type: z.string() }).optional(),
});
class TurnNotActive extends WorkshopError {
  constructor() { super(409, "Codex has not confirmed this turn as active."); }
}
const launchError = () => new WorkshopError(502, "Codex App Server is unavailable or rejected the request.");
const input = (text: string) => [{ type: "text", text }];
type Handler = { method: string; resolve: (result: unknown) => void; reject: (error: Error) => void; timeout: NodeJS.Timeout };
type Active = { emit: Emit; turnId?: string; early: RecordValue[]; timeout: NodeJS.Timeout };
type RecordValue = Record<string, unknown>;

export class CodexAdapter implements Adapter {
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private nextId = 0;
  private requests = new Map<number, Handler>();
  private active = new Map<string, Active>();
  private loaded = new Set<string>();
  private fresh = new Set<string>();
  private members = new Map<string, CodexAdapter>();

  constructor(
    readonly harness: Harness,
    private binary: string,
    private cwd: string,
    private env = Object.fromEntries(Object.entries(process.env).filter(
      ([key]) => !key.startsWith("CODEX_") || ["CODEX_HOME", "CODEX_API_KEY"].includes(key),
    )),
    private roomToolUrl?: string,
  ) {}

  private write(payload: object) {
    const input = this.child?.stdin;
    if (!input?.writable) throw launchError();
    input.write(JSON.stringify(payload) + "\n");
  }

  private request(method: string, params?: object) {
    return new Promise<unknown>((resolve, reject) => {
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        this.requests.delete(id);
        reject(launchError());
      }, 15_000);
      this.requests.set(id, { method, resolve, reject, timeout });
      try { this.write({ id, method, params }); }
      catch {
        clearTimeout(timeout);
        this.requests.delete(id);
        reject(launchError());
      }
    });
  }

  private connect() {
    if (this.ready) return this.ready;
    const child = spawn(this.binary, ["app-server", "--stdio"], {
      cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "ignore"], shell: false,
    });
    this.child = child;
    child.once("error", () => this.lost(child));
    child.once("exit", () => this.lost(child));
    child.stdin.on("error", () => this.lost(child));
    createInterface({ input: child.stdout }).on("line", line => {
      if (this.child !== child) return;
      let data: unknown;
      try { data = JSON.parse(line); } catch { return; }
      if (data && typeof data === "object") this.receive(data as RecordValue);
    });
    this.ready = (async () => {
      await this.request("initialize", { clientInfo: { name: "agent-workshop", version: "0.1.0" } });
      this.write({ method: "initialized" });
    })().catch(error => { this.lost(child); throw error; });
    return this.ready;
  }

  private lost(child: ChildProcess) {
    if (this.child !== child) return;
    this.child = undefined;
    this.ready = undefined;
    this.loaded.clear();
    this.fresh.clear();
    child.kill();
    for (const entry of this.requests.values()) { clearTimeout(entry.timeout); entry.reject(launchError()); }
    this.requests.clear();
    for (const id of this.active.keys()) this.finish(id, "unknown", "Codex stream disconnected.");
  }

  private finish(id: string, state: "completed" | "interrupted" | "failed" | "unknown", text?: string) {
    const entry = this.active.get(id);
    if (!entry) return;
    this.active.delete(id);
    clearTimeout(entry.timeout);
    entry.emit({ kind: "turn", state, text });
  }

  private receive(message: RecordValue) {
    if (message.id !== undefined && typeof message.method === "string") {
      const method = message.method;
      try {
        if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
          this.write({ id: message.id, result: { decision: "decline" } });
        } else {
          this.write({ id: message.id, error: { code: -32601, message: "Workshop does not handle this request." } });
        }
      } catch { if (this.child) this.lost(this.child); }
      return;
    }
    if (typeof message.id === "number") {
      const entry = this.requests.get(message.id);
      if (!entry) return;
      clearTimeout(entry.timeout);
      this.requests.delete(message.id);
      if (message.error) {
        const error = message.error as RecordValue;
        const detail = String(error.message);
        if (entry.method === "turn/interrupt" && error.code === -32600 && /active turn/i.test(detail)) {
          entry.reject(new TurnNotActive());
        } else entry.reject(launchError());
      }
      else entry.resolve(message.result);
      return;
    }
    const params = message.params as RecordValue | undefined;
    if (!params || typeof params.threadId !== "string") return;
    const id = params.threadId;
    const entry = this.active.get(id);
    if (!entry) return;
    const turn = params.turn as RecordValue | undefined;
    const turnId = typeof params.turnId === "string" ? params.turnId : turn?.id;
    if (typeof turnId !== "string") return;
    if (!entry.turnId) {
      if (entry.early.length < 1024) entry.early.push(message);
      else this.finish(id, "unknown", "Codex emitted too many events before acknowledging the turn.");
      return;
    }
    if (turnId !== entry.turnId) return;
    const item = params.item as RecordValue | undefined;
    if (message.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      entry.emit({ kind: "text", text: params.delta, mode: "delta" });
    } else if (message.method === "item/completed" && item?.type === "agentMessage" && typeof item.text === "string") {
      entry.emit({ kind: "text", text: item.text, mode: "final" }, String(item.id));
    } else if (message.method === "item/started" && ["commandExecution", "fileChange", "mcpToolCall"].includes(String(item?.type))) {
      entry.emit({ kind: "tool", text: `Codex tool started (${item?.type})` }, String(item?.id));
    } else if (message.method === "turn/completed") {
      switch (turn?.status) {
        case "completed": case "interrupted": this.finish(id, turn.status); break;
        case "failed": this.finish(id, "failed", "Codex reported a failed turn."); break;
        default: this.finish(id, "unknown", "Unrecognized Codex turn status.");
      }
    }
  }

  private native(thread: z.infer<typeof threadSchema>): NativeSession {
    return { nativeId: thread.id, cwd: thread.cwd, title: thread.name || thread.preview?.slice(0, 120) || "Codex session" };
  }

  async list() {
    await this.connect();
    const sessions: NativeSession[] = [];
    let cursor: string | undefined;
    do {
      const result = z.object({ data: z.array(threadSchema), nextCursor: z.string().nullish() })
        .parse(await this.request("thread/list", { limit: 100, cursor }));
      sessions.push(...result.data.map(thread => this.native(thread)));
      cursor = result.nextCursor ?? undefined;
    } while (cursor && sessions.length < 1000);
    return sessions;
  }

  async create({ cwd, title, roomTools, workspaceWrite }: { cwd: string; title: string; roomTools?: RoomToolConfig; workspaceWrite?: boolean }): Promise<NativeSession> {
    if (roomTools) {
      const child = new CodexAdapter(this.harness, this.binary, cwd, {
        ...this.env, AGENT_WORKSHOP_ROOM_TOKEN: roomTools.token,
      }, roomTools.url);
      try {
        const session = await child.create({ cwd, title, workspaceWrite });
        this.members.set(session.nativeId, child);
        return session;
      } catch (error) {
        await child.close();
        throw error;
      }
    }
    await this.connect();
    const config = this.roomToolUrl ? {
      mcp_servers: { workshop: {
        url: this.roomToolUrl, bearer_token_env_var: "AGENT_WORKSHOP_ROOM_TOKEN",
        enabled_tools: ["roster", "inbox", "send", "board"], default_tools_approval_mode: "approve",
      } },
    } : undefined;
    const result = z.object({ thread: threadSchema }).parse(await this.request("thread/start", {
      cwd, sandbox: workspaceWrite ? "workspace-write" : "read-only", approvalPolicy: "on-request", config,
    }));
    this.loaded.add(result.thread.id);
    this.fresh.add(result.thread.id);
    return { ...this.native(result.thread), title };
  }

  async history(session: NativeSession): Promise<TranscriptEntry[]> {
    const child = this.members.get(session.nativeId);
    if (child) return child.history(session);
    await this.connect();
    if (this.fresh.has(session.nativeId)) return [];
    const part = z.object({ type: z.string(), text: z.string().optional() });
    const item = part.extend({ content: z.array(part).optional() });
    const data = z.object({ thread: z.object({ turns: z.array(z.object({ items: z.array(item) })) }) })
      .parse(await this.request("thread/read", { threadId: session.nativeId, includeTurns: true }));
    const result: TranscriptEntry[] = [];
    for (const { items } of data.thread.turns.slice(-100)) {
      for (const entry of items) {
        if (entry.type === "agentMessage" && entry.text) result.push({ role: "assistant", text: entry.text });
        if (entry.type === "userMessage") {
          const text = entry.content?.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
          if (text) result.push({ role: "user", text });
        }
      }
    }
    return result.slice(-100);
  }

  async resume(session: ManagedSession): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.resume(session);
    await this.connect();
    if (this.active.has(session.nativeId)) throw new WorkshopError(409, "Codex still tracks an active turn.");
    if (this.fresh.has(session.nativeId)) return;
    const result = z.object({ thread: threadSchema }).parse(await this.request("thread/resume", {
      threadId: session.nativeId, excludeTurns: true, sandbox: session.workspaceWrite ? "workspace-write" : "read-only", approvalPolicy: "on-request",
    }));
    if (result.thread.status?.type === "active") throw new WorkshopError(409, "Codex reports an active thread.");
    this.loaded.add(session.nativeId);
  }

  async send(session: ManagedSession, text: string, emit: Emit): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.send(session, text, emit);
    await this.connect();
    const id = session.nativeId;
    if (!this.loaded.has(id)) await this.resume(session);
    const active: Active = { emit, early: [], timeout: setTimeout(() => this.finish(id, "unknown", "Codex turn exceeded Workshop's wait limit."), 300_000) };
    this.active.set(id, active);
    try {
      const sandboxPolicy = session.workspaceWrite
        ? { type: "workspaceWrite", writableRoots: [session.cwd], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true }
        : { type: "readOnly" };
      const result = z.object({ turn: z.object({ id: z.string() }) })
        .parse(await this.request("turn/start", { threadId: id, input: input(text), sandboxPolicy, approvalPolicy: "on-request" }));
      active.turnId = result.turn.id;
      this.fresh.delete(id);
      for (const message of active.early) this.receive(message);
      active.early = [];
    } catch (error) {
      this.finish(id, "unknown", "Codex did not confirm the turn.");
      throw error;
    }
  }

  async interrupt(session: NativeSession): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.interrupt(session);
    const turnId = this.active.get(session.nativeId)?.turnId;
    if (!turnId) throw new WorkshopError(409, "No owned Codex turn to interrupt.");
    for (let attempt = 0; ; attempt++) {
      if (this.active.get(session.nativeId)?.turnId !== turnId) return;
      try {
        await this.request("turn/interrupt", { threadId: session.nativeId, turnId });
        return;
      } catch (error) {
        if (!(error instanceof TurnNotActive) || attempt === 20) throw error;
        await delay(125);
      }
    }
  }

  async steer(session: NativeSession, text: string): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.steer(session, text);
    const turnId = this.active.get(session.nativeId)?.turnId;
    if (!turnId) throw new WorkshopError(409, "No owned Codex turn to steer.");
    await this.request("turn/steer", { threadId: session.nativeId, expectedTurnId: turnId, input: input(text) });
  }

  async close() {
    if (this.child) this.lost(this.child);
    await Promise.allSettled([...this.members.values()].map(member => member.close()));
    this.members.clear();
  }
}
