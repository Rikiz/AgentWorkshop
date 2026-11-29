import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { Harness, NativeSession, TranscriptEntry } from "../../../../packages/contracts/src/index.ts";
import { TurnWatchdog } from "./turn-watchdog.ts";
import { OpenCodeHost, OpenCodeRequestError } from "./opencode-host.ts";
import { WorkshopError, type Adapter, type Emit, type RoomToolConfig, type StoredInput } from "../adapter.ts";

const sessionSchema = z.object({ id: z.string(), title: z.string(), location: z.object({ directory: z.string() }) });
const eventSchema = z.object({
  id: z.string().optional(),
  type: z.string(),
  data: z.object({ sessionID: z.string().optional(), inboxID: z.string().optional(), delta: z.string().optional(), text: z.string().optional() }).optional(),
});
type NativeEvent = z.infer<typeof eventSchema>;
type Active = { emit: Emit; watchdog: TurnWatchdog; inboxId?: string; delivered: boolean; early: NativeEvent[]; visible: boolean; resolving?: boolean };
const publicPart = z.object({ type: z.string(), text: z.string().optional() });
const publicMessage = publicPart.extend({
  id: z.string().optional(),
  content: z.array(publicPart).optional(),
  finish: z.string().optional(),
  time: z.object({ created: z.number().optional(), completed: z.number().optional() }).optional(),
});
type PublicMessage = z.infer<typeof publicMessage>;

function assistantText(message: PublicMessage) {
  return message.content?.filter(part => part.type === "text").map(part => part.text ?? "").join("\n").trim();
}


export class OpenCodeV2Adapter implements Adapter {
  private members = new Map<string, OpenCodeV2Adapter>();
  private active = new Map<string, Active>();
  private host: OpenCodeHost;

  constructor(readonly harness: Harness, private binary: string, private cwd: string) {
    this.host = new OpenCodeHost(binary, cwd, "/api/event", input => {
      const event = eventSchema.safeParse(input);
      if (!event.success) return false;
      if (event.data.type === "server.connected") return true;
      this.receive(event.data);
      return false;
    }, stopped => {
      for (const id of this.active.keys()) this.finish(id, stopped ? "interrupted" : "unknown",
        stopped ? undefined : "OpenCode 事件流已断开。");
    });
  }

  async probe() {
    await this.host.connect();
    z.object({ data: z.array(sessionSchema) }).parse(await this.host.json("/api/session?limit=1"));
  }

  private receive(event: NativeEvent) {
    const id = event.data?.sessionID;
    if (!id) return;
    const active = this.active.get(id);
    if (!active || active.resolving) return;
    active.watchdog.touch();
    if (!active.inboxId) {
      if (active.early.length < 512) active.early.push(event);
      else this.finish(id, "unknown", "收到 OpenCode 事件，但无法关联到本次投递。");
      return;
    }
    if (event.type === "session.inbox.delivered" && event.data?.inboxID === active.inboxId) active.delivered = true;
    if (!active.delivered) {
      if (event.type === "session.execution.failed") this.finish(id, "failed", "OpenCode 未能投递消息。");
      if (event.type === "session.execution.interrupted") this.finish(id, "interrupted");
      return;
    }
    switch (event.type) {
      case "session.text.delta":
        if (event.data?.delta) active.emit({ kind: "text", text: event.data.delta, mode: "delta" }, event.id);
        break;
      case "session.text.ended":
        if (event.data?.text?.trim()) {
          active.visible = true;
          active.emit({ kind: "text", text: event.data.text, mode: "final" }, event.id);
        }
        break;
      case "session.tool.called":
        active.emit({ kind: "tool", text: "OpenCode 开始调用工具" }, event.id);
        break;
      case "session.execution.succeeded": void this.complete(id, active); break;
      case "session.execution.interrupted": this.finish(id, "interrupted"); break;
      case "session.execution.failed": this.finish(id, "failed", "OpenCode 执行失败。"); break;
    }
  }

  private async complete(id: string, active: Active) {
    if (active.visible) { this.finish(id, "completed"); return; }
    active.resolving = true;
    active.watchdog.close();
    let text: string | undefined;
    try {
      text = await this.findVisibleTurn(id, message => message.id === active.inboxId);
    } catch {
      if (this.active.get(id) === active) this.finish(id, "completed", "OpenCode 已结束，但暂时无法核对原生回复。");
      return;
    }
    if (this.active.get(id) !== active) return;
    if (text) active.emit({ kind: "text", mode: "final", text }, "native-output:" + active.inboxId);
    this.finish(id, "completed", text ? undefined : "OpenCode 已结束，但本轮没有可见的助手回复。");
  }

  private async messages(id: string, cursor?: string) {
    const query = cursor ? new URLSearchParams({ cursor, limit: "100" }) : new URLSearchParams({ order: "desc", limit: "100" });
    const { data, cursor: cursors } = z.object({ data: z.array(z.unknown()), cursor: z.object({ next: z.string().nullish() }).optional() })
      .parse(await this.host.json("/api/session/" + encodeURIComponent(id) + "/message?" + query));
    const messages = data.flatMap(value => {
      const parsed = publicMessage.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    });
    return { messages, next: cursors?.next ?? undefined };
  }

  private async findVisibleTurn(id: string, matches: (message: PublicMessage) => boolean) {
    let cursor: string | undefined;
    let terminal: PublicMessage | undefined;
    for (let page = 0; page < 5; page++) {
      const batch = await this.messages(id, cursor);
      for (const message of batch.messages) {
        if (message.type === "user") {
          if (matches(message)) return terminal?.finish === "stop" ? assistantText(terminal) : undefined;
          terminal = undefined;
        } else if (message.type === "assistant" && message.time?.completed && !terminal) {
          terminal = message;
        }
      }
      cursor = batch.next;
      if (!cursor) return;
    }
  }

  async visibleTurnOutput(session: NativeSession, input: StoredInput): Promise<string | undefined> {
    const child = this.members.get(session.nativeId);
    if (child) return child.visibleTurnOutput(session, input);
    await this.host.connect();
    const started = Date.parse(input.at);
    return this.findVisibleTurn(session.nativeId, message => message.text === input.text
      && message.time?.created !== undefined && message.time.created >= started - 2000 && message.time.created < started + 300_000);
  }

  private finish(id: string, state: "completed" | "interrupted" | "failed" | "unknown", text?: string) {
    const active = this.active.get(id);
    if (!active) return;
    this.active.delete(id);
    active.watchdog.close();
    active.emit({ kind: "turn", state, text });
  }

  private native(data: z.infer<typeof sessionSchema>) {
    return { nativeId: data.id, title: data.title, cwd: data.location.directory };
  }

  private path(session: NativeSession) { return "/api/session/" + encodeURIComponent(session.nativeId); }

  async list() {
    await this.host.connect();
    const sessions: NativeSession[] = [];
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({ limit: "100" });
      if (cursor) params.set("cursor", cursor);
      const page = z.object({ data: z.array(sessionSchema), cursor: z.object({ next: z.string().nullish() }) })
        .parse(await this.host.json("/api/session?" + params));
      sessions.push(...page.data.map(item => this.native(item)));
      cursor = page.cursor.next ?? undefined;
    } while (cursor && sessions.length < 1000);
    return sessions;
  }

  async create({ cwd, title, roomTools, roomMember }: { cwd: string; title: string; roomTools?: RoomToolConfig; roomMember?: boolean }): Promise<NativeSession> {
    if (roomMember || roomTools) {
      const adapter = new OpenCodeV2Adapter(this.harness, this.binary, cwd);
      try {
        let attached = false;
        if (roomTools) {
          await adapter.host.connect();
          const location = new URLSearchParams({ "location[directory]": cwd });
          try {
            await adapter.host.json("/api/experimental/mcp/workshop?" + location, { config: {
              type: "remote", url: roomTools.url, oauth: false, codemode: false,
              headers: { Authorization: `Bearer ${roomTools.token}` },
            } }, "PUT");
            const statesSchema = z.object({ data: z.array(z.object({ name: z.string(), status: z.object({ status: z.string() }) })) });
            for (let attempt = 0; attempt < 16; attempt++) {
              const states = statesSchema.parse(await adapter.host.json("/api/mcp?" + location));
              const state = states.data.find(server => server.name === "workshop")?.status.status;
              attached = state === "connected";
              if (state && state !== "pending") break;
              await wait(200);
            }
          } catch (error) {
            if (!(error instanceof OpenCodeRequestError) || ![404, 405].includes(error.upstreamStatus ?? 0)) throw error;
          }
        }
        const session = await adapter.create({ cwd, title });
        this.members.set(session.nativeId, adapter);
        return { ...session, roomTools: attached };
      } catch (error) {
        await adapter.close();
        throw error;
      }
    }
    await this.host.connect();
    const permissions = ["shell", "bash", "edit", "external_directory"].map(action => ({ action, resource: "*", effect: "deny" }));
    const result = z.object({ data: sessionSchema }).parse(await this.host.json("/api/session", { title, location: { directory: cwd }, permissions }));
    return this.native(result.data);
  }

  async history(session: NativeSession): Promise<TranscriptEntry[]> {
    const child = this.members.get(session.nativeId);
    if (child) return child.history(session);
    await this.host.connect();
    const { messages } = await this.messages(session.nativeId);
    const result: TranscriptEntry[] = [];
    for (const entry of messages.reverse()) {
      if (entry.type === "user" && entry.text) result.push({ role: "user", text: entry.text });
      if (entry.type === "assistant") {
        const text = assistantText(entry);
        if (text) result.push({ role: "assistant", text });
      }
    }
    return result;
  }

  private async isActive(id: string) {
    const current = z.object({ data: z.record(z.string(), z.unknown()) }).parse(await this.host.json("/api/session/active"));
    return Object.hasOwn(current.data, id);
  }

  async resume(session: NativeSession): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.resume(session);
    await this.host.connect();
    if (await this.isActive(session.nativeId)) throw new WorkshopError(409, "OpenCode 会话正在执行。");
    z.object({ data: sessionSchema }).parse(await this.host.json(this.path(session)));
  }

  async send(session: NativeSession, text: string, emit: Emit): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.send(session, text, emit);
    await this.resume(session);
    const id = session.nativeId;
    const watchdog = new TurnWatchdog(async () => await this.isActive(id) ? "active" : "inactive", () => this.interrupt(session),
      text => this.finish(id, "unknown", text));
    const active: Active = { emit, delivered: false, early: [], visible: false, watchdog };
    this.active.set(id, active);
    try {
      const result = z.object({ data: z.object({ id: z.string() }) })
        .parse(await this.host.json(this.path(session) + "/prompt", { text, delivery: "queue" }));
      active.inboxId = result.data.id;
      for (const event of active.early) this.receive(event);
      active.early = [];
    } catch (error) {
      this.finish(id, "unknown", "OpenCode 未确认接收消息。");
      throw error;
    }
  }

  async interrupt(session: NativeSession): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.interrupt(session);
    if (!this.active.has(session.nativeId)) throw new WorkshopError(409, "没有可中断的受管 OpenCode 任务。");
    const result = z.object({ interrupted: z.boolean() }).parse(await this.host.json(this.path(session) + "/interrupt?resume=false", {}));
    if (!result.interrupted) throw new WorkshopError(409, "OpenCode 表示没有可中断的受管任务。");
  }

  async steer(session: NativeSession, text: string): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.steer(session, text);
    if (!this.active.has(session.nativeId)) throw new WorkshopError(409, "没有可追加消息的受管 OpenCode 任务。");
    await this.host.json(this.path(session) + "/prompt", { text, delivery: "steer" });
  }

  async stop(session: NativeSession) {
    const child = this.members.get(session.nativeId);
    if (!child) return false;
    await child.host.close(true);
    this.members.delete(session.nativeId);
    return true;
  }

  async close() {
    await this.host.close();
    await Promise.allSettled([...this.members.values()].map(member => member.close()));
    this.members.clear();
  }
}
