import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { Harness, NativeSession, TranscriptEntry } from "../../../../packages/contracts/src/index.ts";
import { WorkshopError, type Adapter, type Emit, type RoomToolConfig } from "../adapter.ts";

const sessionSchema = z.object({ id: z.string(), title: z.string(), location: z.object({ directory: z.string() }) });
const eventSchema = z.object({
  id: z.string().optional(),
  type: z.string(),
  data: z.object({ sessionID: z.string().optional(), inboxID: z.string().optional(), delta: z.string().optional(), text: z.string().optional() }).optional(),
});
type NativeEvent = z.infer<typeof eventSchema>;
type Active = { emit: Emit; timeout: NodeJS.Timeout; inboxId?: string; delivered: boolean; early: NativeEvent[] };
const serviceError = () => new WorkshopError(502, "OpenCode v2 transport or request failed.");

export class OpenCodeV2Adapter implements Adapter {
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private base?: string;
  private password?: string;
  private stream?: AbortController;
  private members = new Map<string, OpenCodeV2Adapter>();
  private active = new Map<string, Active>();

  constructor(readonly harness: Harness, private binary: string, private cwd: string, private env = process.env) {}

  private connect() {
    if (this.ready) return this.ready;
    this.password = randomBytes(32).toString("base64url");
    const child = spawn(this.binary, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: this.cwd, env: { ...this.env, OPENCODE_PASSWORD: this.password, OPENCODE_DISABLE_AUTOUPDATE: "true" },
      stdio: ["ignore", "pipe", "ignore"], shell: false,
    });
    this.child = child;
    this.ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(serviceError()), 15_000);
      const disconnect = () => {
        clearTimeout(timeout);
        reject(serviceError());
        this.lost(child);
      };
      child.once("error", disconnect);
      child.once("exit", disconnect);
      createInterface({ input: child.stdout }).on("line", line => {
        if (this.child !== child || this.base) return;
        const match = line.match(/http:\/\/127\.0\.0\.1:[0-9]+/);
        if (!match) return;
        this.base = match[0];
        const controller = new AbortController();
        this.stream = controller;
        void this.listen(controller.signal, () => {
          clearTimeout(timeout);
          resolve();
        }).catch(disconnect);
      });
    }).catch(error => { this.lost(child); throw error; });
    return this.ready;
  }

  private lost(child: ChildProcess) {
    if (this.child !== child) return;
    this.stream?.abort();
    this.child = undefined;
    this.ready = undefined;
    this.base = undefined;
    this.password = undefined;
    child.kill();
    for (const id of this.active.keys()) this.finish(id, "unknown", "OpenCode event stream disconnected.");
  }

  private async fetch(path: string, body?: object, signal = AbortSignal.timeout(12_000)) {
    try {
      const response = await fetch(this.base + path, {
        method: body === undefined ? "GET" : "POST", redirect: "error", signal,
        headers: {
          Authorization: `Basic ${Buffer.from("opencode:" + this.password).toString("base64")}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw serviceError();
      }
      return response;
    } catch { throw serviceError(); }
  }

  private async json(path: string, body?: object): Promise<unknown> {
    return (await this.fetch(path, body)).json();
  }

  private async listen(signal: AbortSignal, connected: () => void) {
    const response = await this.fetch("/api/event", undefined, signal);
    if (!response.body) throw serviceError();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw serviceError();
        buffer += value;
        if (buffer.length > 2_000_000) throw serviceError();
        let end: number;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          const event = eventSchema.safeParse(JSON.parse(data));
          if (!event.success) continue;
          if (event.data.type === "server.connected") connected();
          else this.receive(event.data);
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  private receive(event: NativeEvent) {
    const id = event.data?.sessionID;
    if (!id) return;
    const active = this.active.get(id);
    if (!active) return;
    if (!active.inboxId) {
      if (active.early.length < 512) active.early.push(event);
      else this.finish(id, "unknown", "OpenCode events arrived before admission could be correlated.");
      return;
    }
    if (event.type === "session.inbox.delivered" && event.data?.inboxID === active.inboxId) active.delivered = true;
    if (!active.delivered) {
      if (event.type === "session.execution.failed") this.finish(id, "failed", "OpenCode failed before delivering the prompt.");
      if (event.type === "session.execution.interrupted") this.finish(id, "interrupted");
      return;
    }
    switch (event.type) {
      case "session.text.delta":
        if (event.data?.delta) active.emit({ kind: "text", text: event.data.delta, mode: "delta" }, event.id);
        break;
      case "session.text.ended":
        if (event.data?.text) active.emit({ kind: "text", text: event.data.text, mode: "final" }, event.id);
        break;
      case "session.tool.called":
        active.emit({ kind: "tool", text: "OpenCode tool started" }, event.id);
        break;
      case "session.execution.succeeded": this.finish(id, "completed"); break;
      case "session.execution.interrupted": this.finish(id, "interrupted"); break;
      case "session.execution.failed": this.finish(id, "failed", "OpenCode reported a failed execution."); break;
    }
  }

  private finish(id: string, state: "completed" | "interrupted" | "failed" | "unknown", text?: string) {
    const active = this.active.get(id);
    if (!active) return;
    this.active.delete(id);
    clearTimeout(active.timeout);
    active.emit({ kind: "turn", state, text });
  }

  private native(data: z.infer<typeof sessionSchema>) {
    return { nativeId: data.id, title: data.title, cwd: data.location.directory };
  }

  private path(session: NativeSession) { return "/api/session/" + encodeURIComponent(session.nativeId); }

  async list() {
    await this.connect();
    const sessions: NativeSession[] = [];
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({ limit: "100" });
      if (cursor) params.set("cursor", cursor);
      const page = z.object({ data: z.array(sessionSchema), cursor: z.object({ next: z.string().nullish() }) })
        .parse(await this.json("/api/session?" + params));
      sessions.push(...page.data.map(item => this.native(item)));
      cursor = page.cursor.next ?? undefined;
    } while (cursor && sessions.length < 1000);
    return sessions;
  }

  async create({ cwd, title, roomTools }: { cwd: string; title: string; roomTools?: RoomToolConfig }): Promise<NativeSession> {
    if (roomTools) {
      const directory = join(cwd, ".opencode");
      await mkdir(directory, { mode: 0o700, recursive: true });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkshopError(409, "Invalid OpenCode project configuration directory.");
      const config = join(directory, "opencode.json");
      const existing = await lstat(config + "c").catch(() => undefined);
      if (existing) throw new WorkshopError(409, "The worktree already has OpenCode MCP configuration. Link an existing session instead.");
      const settings = {
        mcp: { servers: { workshop: {
          type: "remote", url: roomTools.url, oauth: false, codemode: false,
          headers: { Authorization: "Bearer {env:AGENT_WORKSHOP_ROOM_TOKEN}" },
        } } },
      };
      await writeFile(config, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 }).catch(() => {
        throw new WorkshopError(409, "Cannot create a private OpenCode room configuration in this directory.");
      });
      const adapter = new OpenCodeV2Adapter(this.harness, this.binary, cwd, { ...this.env, AGENT_WORKSHOP_ROOM_TOKEN: roomTools.token });
      try {
        const session = await adapter.create({ cwd, title });
        this.members.set(session.nativeId, adapter);
        return session;
      } catch (error) {
        await adapter.close();
        throw error;
      }
    }
    await this.connect();
    const permissions = ["shell", "bash", "edit", "external_directory"].map(action => ({ action, resource: "*", effect: "deny" }));
    const result = z.object({ data: sessionSchema }).parse(await this.json("/api/session", { title, location: { directory: cwd }, permissions }));
    return this.native(result.data);
  }

  async history(session: NativeSession): Promise<TranscriptEntry[]> {
    const child = this.members.get(session.nativeId);
    if (child) return child.history(session);
    await this.connect();
    const part = z.object({ type: z.string(), text: z.string().optional() });
    const message = part.extend({ content: z.array(part).optional() });
    const { data } = z.object({ data: z.array(z.unknown()) })
      .parse(await this.json(this.path(session) + "/message?order=desc&limit=100"));
    const result: TranscriptEntry[] = [];
    for (const value of data.reverse()) {
      const parsed = message.safeParse(value);
      if (!parsed.success) continue;
      const entry = parsed.data;
      if (entry.type === "user" && entry.text) result.push({ role: "user", text: entry.text });
      if (entry.type === "assistant") {
        const text = entry.content?.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
        if (text) result.push({ role: "assistant", text });
      }
    }
    return result;
  }

  async resume(session: NativeSession): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.resume(session);
    await this.connect();
    const current = z.object({ data: z.record(z.string(), z.unknown()) }).parse(await this.json("/api/session/active"));
    if (Object.hasOwn(current.data, session.nativeId)) throw new WorkshopError(409, "OpenCode reports an active session.");
    z.object({ data: sessionSchema }).parse(await this.json(this.path(session)));
  }

  async send(session: NativeSession, text: string, emit: Emit): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.send(session, text, emit);
    await this.resume(session);
    const id = session.nativeId;
    const active: Active = { emit, delivered: false, early: [], timeout: setTimeout(() => this.finish(id, "unknown", "OpenCode execution exceeded Workshop's wait limit."), 300_000) };
    this.active.set(id, active);
    try {
      const result = z.object({ data: z.object({ id: z.string() }) })
        .parse(await this.json(this.path(session) + "/prompt", { text, delivery: "queue" }));
      active.inboxId = result.data.id;
      for (const event of active.early) this.receive(event);
      active.early = [];
    } catch (error) {
      this.finish(id, "unknown", "OpenCode did not confirm the prompt.");
      throw error;
    }
  }

  async interrupt(session: NativeSession): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.interrupt(session);
    if (!this.active.has(session.nativeId)) throw new WorkshopError(409, "No owned OpenCode execution to interrupt.");
    const result = z.object({ interrupted: z.boolean() }).parse(await this.json(this.path(session) + "/interrupt?resume=false", {}));
    if (!result.interrupted) throw new WorkshopError(409, "OpenCode reported no managed execution to interrupt.");
  }

  async steer(session: NativeSession, text: string): Promise<void> {
    const child = this.members.get(session.nativeId);
    if (child) return child.steer(session, text);
    if (!this.active.has(session.nativeId)) throw new WorkshopError(409, "No owned OpenCode execution to steer.");
    await this.json(this.path(session) + "/prompt", { text, delivery: "steer" });
  }

  async close() {
    if (this.child) this.lost(this.child);
    await Promise.allSettled([...this.members.values()].map(member => member.close()));
    this.members.clear();
  }
}
