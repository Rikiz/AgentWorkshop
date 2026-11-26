import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { Harness, NativeSession } from "../../../../packages/contracts/src/index.ts";
import { WorkshopError, type Adapter, type Emit } from "../adapter.ts";

const manifestEntry = z.object({
  id: z.string().regex(/^external-[a-z0-9-]{1,48}$/),
  name: z.string().min(1).max(60),
  command: z.string().refine(isAbsolute),
  args: z.array(z.string().max(4096)).max(32).default([]),
  env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(32).default([]),
});
type ManifestEntry = z.infer<typeof manifestEntry>;
const nativeSession = z.object({ nativeId: z.string().min(1).max(400), title: z.string().max(120), cwd: z.string().refine(isAbsolute) });
const event = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), mode: z.enum(["delta", "final"]).optional(), text: z.string().max(64_000) }),
  z.object({ kind: z.literal("tool") }),
  z.object({ kind: z.literal("turn"), state: z.enum(["completed", "failed", "interrupted", "unknown"]) }),
]);
const packet = z.object({
  id: z.number().optional(), method: z.string().optional(),
  result: z.unknown().optional(), error: z.unknown().optional(), params: z.unknown().optional(),
});
const streamPacket = z.object({ streamId: z.string(), key: z.string().max(128).optional(), event });
const offline = () => new WorkshopError(502, "External Adapter did not confirm the operation.");
type Request = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Stream = { session: string; emit: Emit; timer: NodeJS.Timeout };

export async function loadExternalAdapters(cwd: string) {
  const file = process.env.WORKSHOP_ADAPTER_MANIFEST;
  if (!file) return [];
  if (!isAbsolute(file)) throw new Error("WORKSHOP_ADAPTER_MANIFEST must be an absolute path.");
  const raw = await readFile(file, "utf8");
  if (raw.length > 128_000) throw new Error("External adapter manifest exceeds the size limit.");
  const manifest = z.object({ version: z.literal(1), adapters: z.array(manifestEntry).max(16) }).parse(JSON.parse(raw));
  if (new Set(manifest.adapters.map(entry => entry.id)).size !== manifest.adapters.length) throw new Error("Duplicate external adapter IDs.");
  return manifest.adapters.map(entry => new ExternalAdapter(entry, cwd));
}

export class ExternalAdapter implements Adapter {
  readonly harness: Harness;
  private child?: ChildProcess;
  private start?: Promise<void>;
  private nextId = 0;
  private requests = new Map<number, Request>();
  private streams = new Map<string, Stream>();

  constructor(private config: ManifestEntry, private cwd: string) {
    this.harness = {
      id: config.id, name: config.name, status: "registered",
      capabilities: ["list", "create", "resume", "stream", "interrupt"],
    };
  }

  private connect() {
    if (this.start) return this.start;
    const env = Object.fromEntries(["PATH", "HOME", "LANG", ...this.config.env].map(key => [key, process.env[key]]));
    const child = spawn(this.config.command, this.config.args, { cwd: this.cwd, env, shell: false, stdio: ["pipe", "pipe", "ignore"] });
    this.child = child;
    child.once("error", () => this.disconnect(child));
    child.once("exit", () => this.disconnect(child));
    child.stdin.on("error", () => this.disconnect(child));
    let pending = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.child !== child) return;
      pending += chunk;
      if (pending.length > 1_000_000) { this.disconnect(child); return; }
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        try { this.receive(packet.parse(JSON.parse(line))); }
        catch { this.disconnect(child); return; }
      }
    });
    this.start = this.request("initialize", { protocol: 1 }).then(result => {
      const info = z.object({ protocol: z.literal(1), version: z.string().min(1).max(100) }).parse(result);
      this.harness.version = info.version;
      this.harness.status = "available";
    }).catch(error => { this.disconnect(child); throw error; });
    return this.start;
  }

  private receive(data: z.infer<typeof packet>) {
    if (data.id !== undefined && !data.method) {
      const request = this.requests.get(data.id);
      if (!request) return;
      this.requests.delete(data.id);
      clearTimeout(request.timer);
      if (data.error !== undefined) request.reject(offline());
      else request.resolve(data.result);
      return;
    }
    if (data.method !== "event" || data.id !== undefined) return;
    const parsed = streamPacket.safeParse(data.params);
    if (!parsed.success) return;
    const { streamId, event: value, key } = parsed.data;
    const stream = this.streams.get(streamId);
    if (!stream) return;
    if (value.kind === "turn") this.end(streamId);
    stream.emit(value.kind === "tool" ? { kind: "tool", text: "External adapter reported a tool event." } : value, key);
  }

  private end(id: string) {
    const active = this.streams.get(id);
    if (!active) return;
    this.streams.delete(id);
    clearTimeout(active.timer);
    return active;
  }

  private disconnect(child: ChildProcess) {
    if (this.child !== child) return;
    this.start = undefined;
    this.child = undefined;
    this.harness.status = "registered";
    child.kill();
    for (const request of this.requests.values()) { clearTimeout(request.timer); request.reject(offline()); }
    this.requests.clear();
    for (const id of this.streams.keys()) this.end(id)?.emit({ kind: "turn", state: "unknown", text: "External Adapter disconnected." });
  }

  private request(method: string, params?: object) {
    return new Promise<unknown>((resolve, reject) => {
      const child = this.child;
      if (!child?.stdin?.writable) { reject(offline()); return; }
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(offline());
      }, 15_000);
      this.requests.set(id, { timer, resolve, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  async list() {
    await this.connect();
    return z.array(nativeSession).max(1000).parse(await this.request("session/list"));
  }
  async create({ cwd, title }: { cwd: string; title: string }) {
    await this.connect();
    const result = nativeSession.parse(await this.request("session/create", { cwd, title }));
    if (result.cwd !== cwd) throw new WorkshopError(409, "External adapter returned a different working directory.");
    return result;
  }
  async resume(session: NativeSession) {
    await this.connect();
    await this.request("session/resume", { nativeId: session.nativeId });
  }
  async send(session: NativeSession, text: string, emit: Emit) {
    await this.connect();
    const streamId = randomUUID();
    this.streams.set(streamId, {
      session: session.nativeId, emit,
      timer: setTimeout(() => this.end(streamId)?.emit({ kind: "turn", state: "unknown", text: "External Adapter turn timed out." }), 300_000),
    });
    try { await this.request("turn/start", { nativeId: session.nativeId, streamId, text }); }
    catch (error) { this.end(streamId); throw error; }
  }
  async interrupt(session: NativeSession) {
    const active = [...this.streams.entries()].find(([, stream]) => stream.session === session.nativeId);
    if (!active) throw new WorkshopError(409, "No owned external turn to interrupt.");
    await this.request("turn/interrupt", { nativeId: session.nativeId, streamId: active[0] });
  }
  async close() { if (this.child) this.disconnect(this.child); }
}
