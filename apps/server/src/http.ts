import Fastify from "fastify";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { capabilities, messageSchema, titleSchema } from "../../../packages/contracts/src/index.ts";
import { MockAdapter, WorkshopError } from "./adapter.ts";
import { SessionManager } from "./sessions.ts";
import { discoverHarnesses } from "./native/discovery.ts";
import { loadExternalAdapters } from "./native/external.ts";
import type { Harness } from "../../../packages/contracts/src/index.ts";
import { RoomRuntime } from "./rooms.ts";
import { registerRoomMcp } from "./room-mcp.ts";
import { Store } from "./store.ts";
import { browseWorkspace, workspacePath } from "./workspace.ts";

const idSchema = z.object({ id: z.string().min(1).max(512) });
const cursorSchema = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0);

export async function createServer(db: string, cwd: string, options: { scanNative?: boolean } = {}) {
  const server = Fastify({ bodyLimit: 128 * 1024, logger: false });
  const store = new Store(db);
  const mock = new MockAdapter();
  const external = await loadExternalAdapters(cwd);
  const sessions = new SessionManager(store, new Map([mock, ...external].map(adapter => [adapter.harness.id, adapter])));
  const rooms = new RoomRuntime(store, sessions, db === ":memory:" ? undefined : path.join(path.dirname(db), "worktrees"));
  let inventory: Harness[] = [];
  let scanning: Promise<Harness[]> | undefined;
  function scan() {
    if (!scanning) scanning = (async () => {
      const probes = await discoverHarnesses(cwd, sessions.adapters);
      for (const { harness, adapter } of probes) if (adapter) sessions.adapters.set(harness.id, adapter);
      inventory = probes.map(probe => probe.harness);
      return inventory;
    })().finally(() => { scanning = undefined; });
    return scanning;
  }
  if (options.scanNative !== false) await scan();
  await server.register(websocket, { options: { maxPayload: 4096 } });

  const parseJson = server.getDefaultJsonParser("error", "error");
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  server.removeContentTypeParser("application/json");
  server.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    let text: string;
    try { text = utf8.decode(body as Buffer); }
    catch { done(new WorkshopError(400, "请求正文须使用 UTF-8 编码。")); return; }
    parseJson(request, text, done);
  });

  server.addHook("onRequest", async request => {
    const host = request.headers.host ?? "";
    const origin = request.headers.origin;
    if (!/^127\.0\.0\.1(?::[0-9]+)?$/.test(host)) throw new WorkshopError(403, "只能访问本地服务。");
    if (origin && origin !== `http://${host}`) throw new WorkshopError(403, "请求来源无效。");
    if (request.url.startsWith("/api/") && !["GET", "HEAD"].includes(request.method) && request.headers["x-workshop"] !== "1") {
      throw new WorkshopError(403, "请求缺少工作台标识。");
    }
  });

  server.setErrorHandler((error, _request, reply) => {
    if (error instanceof WorkshopError) return reply.code(error.statusCode).send({ error: error.message });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "请检查输入内容。" });
    const code = (error as { statusCode?: number }).statusCode;
    if (code && code >= 400 && code < 500) return reply.code(code).send({ error: "请求无效。" });
    return reply.code(500).send({ error: "工作台操作失败。" });
  });

  server.get("/api/state", async () => {
    const allRooms = store.rooms();
    return {
      cwd, sessions: store.sessions(), rooms: allRooms,
      roomReadiness: Object.fromEntries(allRooms.map(room => [room.id, rooms.readiness(room)])),
      harnesses: [...inventory, ...external.map(adapter => adapter.harness), mock.harness], capabilities,
    };
  });
  server.post("/api/harnesses/scan", async () => { await scan(); return inventory; });
  server.post("/api/harnesses/:id/discover", async request => sessions.discover(idSchema.parse(request.params).id));
  server.post("/api/sessions", async request => {
    const data = z.object({ harness: z.string().min(1), title: titleSchema, cwd: z.string().min(1).max(4096) }).parse(request.body);
    return sessions.create(data.harness, data.title, data.cwd);
  });
  server.get("/api/sessions/:id/history", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return sessions.history(idSchema.parse(request.params).id);
  });
  server.post("/api/sessions/:id/resume", async request => {
    await sessions.resume(idSchema.parse(request.params).id);
    return { ok: true };
  });
  server.post("/api/sessions/:id/input", async request => {
    const { text } = z.object({ text: messageSchema }).parse(request.body);
    await sessions.send(idSchema.parse(request.params).id, text);
    return { ok: true };
  });
  server.post("/api/sessions/:id/interrupt", async request => {
    await sessions.interrupt(idSchema.parse(request.params).id);
    return { ok: true };
  });
  registerRoomMcp(server, rooms);
  const cwdSchema = z.string().min(1).max(4096);
  server.post("/api/workspaces/browse", async request => browseWorkspace(z.object({ cwd: cwdSchema.optional() }).parse(request.body).cwd));
  server.post("/api/workspaces/validate", async request => ({ cwd: await workspacePath(z.object({ cwd: cwdSchema }).parse(request.body).cwd) }));
  server.post("/api/rooms", async request => {
    const { title, cwd } = z.object({ title: titleSchema, cwd: cwdSchema }).parse(request.body);
    return rooms.create(title, cwd);
  });
  server.post("/api/rooms/:id/clone", async request => {
    const { title } = z.object({ title: titleSchema }).parse(request.body);
    return rooms.clone(idSchema.parse(request.params).id, title, `http://${request.headers.host}`);
  });
  server.post("/api/rooms/:id/workspace", async request => {
    const { cwd } = z.object({ cwd: cwdSchema }).parse(request.body);
    return rooms.setWorkspace(idSchema.parse(request.params).id, cwd);
  });
  server.get("/api/rooms/:id/inbox", async request => rooms.inbox(idSchema.parse(request.params).id));
  server.post("/api/rooms/:id/attach", async request => {
    const { member } = z.object({ member: z.string().max(512) }).parse(request.body);
    return rooms.attach(idSchema.parse(request.params).id, member);
  });
  server.post("/api/rooms/:id/detach", async request => {
    const { member } = z.object({ member: z.string().max(512) }).parse(request.body);
    return rooms.detach(idSchema.parse(request.params).id, member);
  });
  server.post("/api/rooms/:id/lead", async request => {
    const { member } = z.object({ member: z.string().min(1).max(512).nullable() }).parse(request.body);
    return rooms.setLead(idSchema.parse(request.params).id, member ?? undefined);
  });
  server.post("/api/rooms/:id/provision", async request => {
    const { harness, title, workspaceWrite } = z.object({
      harness: z.string().max(100), title: titleSchema, workspaceWrite: z.boolean().optional(),
    }).parse(request.body);
    return rooms.provision(idSchema.parse(request.params).id, harness, title, `http://${request.headers.host}`, workspaceWrite);
  });
  server.post("/api/rooms/:id/start", async request => {
    const { text, mode } = z.object({ text: messageSchema, mode: z.enum(["analysis", "code", "manual"]).default("analysis") }).parse(request.body);
    return rooms.start(idSchema.parse(request.params).id, text, mode);
  });
  server.post("/api/rooms/:id/recover", async request => {
    const { mode } = z.object({ mode: z.enum(["analysis", "code"]).optional() }).parse(request.body ?? {});
    return rooms.recover(idSchema.parse(request.params).id, mode);
  });
  server.post("/api/rooms/:id/stop", async request => {
    const { member } = z.object({ member: z.string().max(512).optional() }).parse(request.body ?? {});
    return rooms.stop(idSchema.parse(request.params).id, member);
  });
  server.post("/api/rooms/:id/review", async request => rooms.review(idSchema.parse(request.params).id));
  server.get("/api/rooms/:id/records", async request => rooms.records(idSchema.parse(request.params).id));
  server.post("/api/rooms/:id/records", async request => {
    const input = z.object({
      kind: z.enum(["assignment", "decision"]), text: messageSchema,
      owner: z.string().max(512).optional(),
    }).parse(request.body);
    return rooms.addRecord(idSchema.parse(request.params).id, input.kind, input.text, input.owner);
  });
  server.post("/api/rooms/:id/records/close", async request => {
    const { record } = z.object({ record: z.uuid() }).parse(request.body);
    return rooms.closeAssignment(idSchema.parse(request.params).id, record);
  });
  server.post("/api/rooms/:id/artifacts", async request => {
    const { member, path, text } = z.object({ member: z.string().max(512), path: z.string().min(1).max(4096), text: titleSchema }).parse(request.body);
    return rooms.shareArtifact(idSchema.parse(request.params).id, member, path, text);
  });
  server.post("/api/rooms/:id/finalize", async request => {
    const { result, check } = z.object({
      result: messageSchema, check: z.object({ member: z.string().max(512), path: z.string().min(1).max(4096), expected: z.string().min(1).max(4000), sha256: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
    }).parse(request.body);
    return rooms.finalize(idSchema.parse(request.params).id, result, check);
  });
  server.get("/api/events", async request => {
    const query = z.object({ after: cursorSchema, scope: z.string().optional() }).parse(request.query);
    return store.events(query.after, query.scope);
  });
  server.get("/api/live", { websocket: true }, (socket, request) => {
    const query = z.object({ after: cursorSchema }).safeParse(request.query);
    if (!query.success) { socket.close(1008); return; }
    let after = query.data.after;
    const send = (event: ReturnType<Store["events"]>[number]) => {
      if (socket.readyState !== 1) return;
      if (socket.bufferedAmount > 2_000_000) { socket.close(1013); return; }
      socket.send(JSON.stringify(event));
      after = event.seq;
    };
    const unsubscribe = store.subscribe(send);
    socket.once("close", unsubscribe);
    socket.on("error", unsubscribe);
    while (socket.readyState === 1 && socket.bufferedAmount <= 2_000_000) {
      const batch = store.events(after);
      batch.forEach(send);
      if (batch.length < 1000) break;
    }
  });

  const dist = path.resolve("apps/web/dist");
  if (existsSync(dist)) {
    await server.register(fastifyStatic, { root: dist });
    server.get("/", async (_request, reply) => reply.sendFile("index.html"));
  }

  server.addHook("onClose", async () => {
    rooms.close();
    await scanning?.catch(() => undefined);
    await Promise.allSettled([...sessions.adapters.values()].map(adapter => adapter.close()));
    store.close();
  });
  return { server, sessions, store, rooms };
}
