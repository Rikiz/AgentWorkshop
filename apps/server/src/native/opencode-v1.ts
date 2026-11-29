import { z } from "zod";
import type { Harness, NativeSession, TranscriptEntry } from "../../../../packages/contracts/src/index.ts";
import { WorkshopError, type Adapter, type Emit, type RoomToolConfig } from "../adapter.ts";
import { TurnWatchdog } from "./turn-watchdog.ts";
import { OpenCodeHost, OpenCodeRequestError } from "./opencode-host.ts";

const sessionSchema = z.object({ id: z.string(), title: z.string(), directory: z.string() });
const part = z.object({ type: z.string(), text: z.string().optional() });
const eventSchema = z.object({ type: z.string(), properties: z.record(z.string(), z.unknown()).optional() });
type Active = { emit: Emit; watchdog: TurnWatchdog; textParts: Set<string> };

export class OpenCodeV1Adapter implements Adapter {
  private host: OpenCodeHost;
  private members = new Map<string, OpenCodeV1Adapter>();
  private active = new Map<string, Active>();

  constructor(readonly harness: Harness, private binary: string, cwd: string) {
    this.host = new OpenCodeHost(binary, cwd, "/event", value => this.receive(value), stopped => {
      for (const id of this.active.keys()) this.finish(id, stopped ? "interrupted" : "unknown");
    });
  }

  private receive(input: unknown) {
    const parsed = eventSchema.safeParse(input);
    if (!parsed.success) return false;
    const { type, properties } = parsed.data;
    if (type === "server.connected") return true;
    if (!properties) return false;
    const updated = properties.part as { sessionID?: string; id?: string; type?: string; text?: string; time?: { end?: number } } | undefined;
    const id = properties.sessionID ?? updated?.sessionID;
    if (typeof id !== "string") return false;
    const active = this.active.get(id);
    if (!active) return false;
    active.watchdog.touch();
    if (type === "message.part.updated" && updated?.type === "text" && typeof updated.id === "string") {
      active.textParts.add(updated.id);
      if (typeof updated.text === "string" && updated.time?.end) active.emit({ kind: "text", text: updated.text, mode: "final" }, updated.id);
    } else if (type === "message.part.delta" && properties.field === "text" && typeof properties.partID === "string"
      && active.textParts.has(properties.partID) && typeof properties.delta === "string") {
      active.emit({ kind: "text", text: properties.delta, mode: "delta" });
    } else if (type === "session.error") this.finish(id, "failed");
    else if (type === "session.idle") this.finish(id, "completed");
    return false;
  }

  private finish(id: string, state: "completed" | "failed" | "interrupted" | "unknown", text?: string) {
    const active = this.active.get(id);
    if (!active) return;
    this.active.delete(id);
    active.watchdog.close();
    active.emit({ kind: "turn", state, text });
  }

  private native(value: z.infer<typeof sessionSchema>) {
    return { nativeId: value.id, title: value.title, cwd: value.directory };
  }

  private path(session: NativeSession, operation = "", query: Record<string, string> = {}) {
    return "/session/" + encodeURIComponent(session.nativeId) + operation + "?" + new URLSearchParams({ directory: session.cwd, ...query });
  }

  async probe() {
    await this.host.connect();
    z.array(sessionSchema).parse(await this.host.json("/session?limit=1"));
  }

  async list() {
    await this.host.connect();
    return z.array(sessionSchema).parse(await this.host.json("/session?limit=1000")).map(value => this.native(value));
  }

  async create({ cwd, title, roomMember, roomTools }: { cwd: string; title: string; roomMember?: boolean; roomTools?: RoomToolConfig }): Promise<NativeSession> {
    if (roomMember || roomTools) {
      const child = new OpenCodeV1Adapter(this.harness, this.binary, cwd);
      try {
        const session = await child.create({ cwd, title });
        let attached = false;
        if (roomTools) {
          try {
            const result = await child.host.json("/mcp?" + new URLSearchParams({ directory: cwd }), { name: "workshop", config: {
              type: "remote", url: roomTools.url, oauth: false, headers: { Authorization: `Bearer ${roomTools.token}` },
            } });
            attached = z.object({ workshop: z.object({ status: z.literal("connected") }) }).safeParse(result).success;
          } catch (error) {
            if (!(error instanceof OpenCodeRequestError) || ![404, 405].includes(error.upstreamStatus ?? 0)) throw error;
          }
        }
        this.members.set(session.nativeId, child);
        return { ...session, roomTools: attached };
      } catch (error) {
        await child.close();
        throw error;
      }
    }
    await this.host.connect();
    const permission = ["bash", "edit", "external_directory"].map(permission => ({ permission, pattern: "*", action: "deny" }));
    return this.native(sessionSchema.parse(await this.host.json("/session?" + new URLSearchParams({ directory: cwd }), { title, permission })));
  }

  async history(session: NativeSession): Promise<TranscriptEntry[]> {
    const child = this.members.get(session.nativeId);
    if (child) return child.history(session);
    await this.host.connect();
    const messages = z.array(z.object({ info: z.object({ role: z.enum(["user", "assistant"]) }), parts: z.array(part) }))
      .parse(await this.host.json(this.path(session, "/message", { limit: "100" })));
    return messages.flatMap(({ info, parts }) => {
      const text = parts.filter(value => value.type === "text").map(value => value.text ?? "").join("\n");
      return text ? [{ role: info.role, text }] : [];
    });
  }

  private async isActive(session: NativeSession) {
    const status = z.record(z.string(), z.object({ type: z.string() })).parse(await this.host.json("/session/status?" + new URLSearchParams({ directory: session.cwd })));
    return !!status[session.nativeId] && status[session.nativeId].type !== "idle";
  }

  async resume(session: NativeSession): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.resume(session);
    await this.host.connect();
    if (this.active.has(session.nativeId)) throw new WorkshopError(409, "OpenCode 会话正在执行。");
    if (await this.isActive(session)) throw new WorkshopError(409, "OpenCode 会话正在执行。");
    sessionSchema.parse(await this.host.json(this.path(session)));
  }

  async send(session: NativeSession, text: string, emit: Emit): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.send(session, text, emit);
    await this.resume(session);
    const id = session.nativeId;
    const watchdog = new TurnWatchdog(async () => await this.isActive(session) ? "active" : "inactive", () => this.interrupt(session),
      text => this.finish(id, "unknown", text));
    this.active.set(id, { emit, textParts: new Set(), watchdog });
    try {
      await this.host.json(this.path(session, "/prompt_async"), { parts: [{ type: "text", text }] });
    } catch (error) {
      this.finish(id, "unknown");
      throw error;
    }
  }

  async interrupt(session: NativeSession): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.interrupt(session);
    if (!this.active.has(session.nativeId)) throw new WorkshopError(409, "没有正在执行的 OpenCode 会话。");
    const ok = z.boolean().parse(await this.host.json(this.path(session, "/abort"), {}));
    if (!ok) throw new WorkshopError(502, "OpenCode 未确认中断。");
    this.finish(session.nativeId, "interrupted");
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
