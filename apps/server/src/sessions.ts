import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Session, NativeSession } from "../../../packages/contracts/src/index.ts";
import { type Adapter, type RoomToolConfig, WorkshopError } from "./adapter.ts";
import { safeText, Store } from "./store.ts";

export class SessionManager {
  private operations = new Set<string>();
  constructor(private store: Store, public adapters: Map<string, Adapter>) {}

  get(id: string) {
    const session = this.store.session(id);
    if (!session) throw new WorkshopError(404, "Session not found.");
    return session;
  }

  private adapter(harness: string) {
    const adapter = this.adapters.get(harness);
    if (!adapter) throw new WorkshopError(409, "This Harness adapter is unavailable.");
    return adapter;
  }

  private record(harness: string, native: NativeSession, owned: boolean, workspaceWrite?: boolean) {
    const id = `${harness}:${native.nativeId}`;
    const old = this.store.session(id);
    if (old) return old;
    const session: Session = { ...native, title: safeText(native.title), id, harness, owned, workspaceWrite, state: "idle" };
    this.store.saveSession(session);
    return session;
  }

  async discover(harness: string) {
    const rows = await this.adapter(harness).list();
    return rows.map(row => this.record(harness, row, false));
  }

  async create(harness: string, title: string, cwd: string, roomTools?: RoomToolConfig, workspaceWrite?: boolean) {
    if (!isAbsolute(cwd)) throw new WorkshopError(400, "Use an absolute workspace path.");
    const path = await realpath(cwd).catch(() => undefined);
    if (!path || !(await stat(path)).isDirectory()) throw new WorkshopError(400, "Workspace directory does not exist.");
    const adapter = this.adapter(harness);
    if (workspaceWrite && !adapter.harness.capabilities.includes("workspaceWrite")) {
      throw new WorkshopError(409, "This Harness does not support managed worktree writes.");
    }
    const native = await adapter.create({ title: safeText(title), cwd: path, roomTools, workspaceWrite });
    if (native.cwd !== path) throw new WorkshopError(409, "Harness reported an unexpected workspace.");
    return this.record(harness, native, true, workspaceWrite);
  }

  private async exclusive<T>(id: string, work: (session: Session, adapter: Adapter) => Promise<T>) {
    const session = this.get(id);
    if (!session.owned) throw new WorkshopError(409, "Discovered sessions are read-only.");
    if (this.operations.has(id)) throw new WorkshopError(409, "Another operation is in progress.");
    this.operations.add(id);
    try { return await work(session, this.adapter(session.harness)); }
    finally { this.operations.delete(id); }
  }

  async history(id: string) {
    const session = this.get(id);
    const adapter = this.adapter(session.harness);
    if (!adapter.history) throw new WorkshopError(409, "Native history is unavailable for this Harness.");
    return (await adapter.history(session)).map(entry => ({ ...entry, text: safeText(entry.text).slice(0, 24_000) }));
  }

  async resume(id: string) {
    return this.exclusive(id, async (session, adapter) => {
      if (session.state === "running") throw new WorkshopError(409, "The session has an active turn.");
      await adapter.resume(session);
      this.store.transaction(() => {
        this.store.saveSession({ ...session, state: "idle" });
        this.store.append({ scope: id, kind: "turn", state: "idle", text: "Session resumed." });
      });
    });
  }

  async send(id: string, text: string, source = "user") {
    return this.exclusive(id, async (session, adapter) => {
      if (["running", "unknown"].includes(session.state)) throw new WorkshopError(409, "Resolve the current turn before sending.");
      const turn = randomUUID();
      this.store.transaction(() => {
        this.store.saveSession({ ...session, state: "running" });
        this.store.append({ scope: id, kind: "input", text, source });
        this.store.append({ scope: id, kind: "turn", state: "running" });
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
          this.store.append({ scope: id, kind: "text", mode: "delta", text: fragment.slice(0, end) });
          fragment = fragment.slice(end);
        }
        if (fragment.length > 64_000) {
          fragment = "";
          elided = true;
        }
      };
      try {
        await adapter.send(session, text, (event, key) => {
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
          const draft = { ...event, scope: id, key: key ? `${turn}:${key}` : undefined };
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
            this.store.append({ scope: id, kind: "turn", state: "unknown", text: "Harness did not confirm admission." });
          });
        }
        throw error;
      }
    });
  }

  async interrupt(id: string) {
    return this.exclusive(id, async (session, adapter) => {
      if (session.state !== "running") throw new WorkshopError(409, "No managed turn is running.");
      await adapter.interrupt(session);
    });
  }

  async steer(id: string, text: string) {
    return this.exclusive(id, async (session, adapter) => {
      if (session.state !== "running" || !adapter.steer) throw new WorkshopError(409, "Live steering is unavailable.");
      await adapter.steer(session, text);
      this.store.append({ scope: id, kind: "input", text, source: "room" });
    });
  }
}
