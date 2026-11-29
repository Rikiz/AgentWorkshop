import { DatabaseSync } from "node:sqlite";
import type { EventDraft, WorkshopEvent, Session, Room, RoomMessage, RoomRecord } from "../../../packages/contracts/src/index.ts";

const secrets = ["CODEX_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OPENCODE_API_KEY", "OPENCODE_PASSWORD"]
  .flatMap(name => {
    const value = process.env[name];
    return value && value.length >= 12 ? [value] : [];
  });

export function safeText(text: string) {
  for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[redacted]")
    .replace(/\b(?:awroom_[\w-]{20,}|sk-[\w-]{12,}|gh[pousr]_[\w]{16,}|github_pat_[\w_]{16,}|AKIA[A-Z0-9]{16})\b/g, "[redacted]")
    .replace(/\bBearer\s+[\w.~+/=-]{12,}/gi, "Bearer [redacted]")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/g, "[redacted]");
}

export class Store {
  private db: DatabaseSync;
  private listeners = new Set<(event: WorkshopEvent) => void>();
  private pending?: WorkshopEvent[];

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, room TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS room_records (id TEXT PRIMARY KEY, room TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS records_room ON room_records(room);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, scope TEXT NOT NULL, key TEXT, body TEXT NOT NULL, UNIQUE(scope,key));
      CREATE INDEX IF NOT EXISTS events_scope ON events(scope,seq);
      CREATE INDEX IF NOT EXISTS inbox_room ON inbox(room);
    `);
    for (const session of this.sessions()) {
      if (session.state === "running") {
        this.transaction(() => {
          this.saveSession({ ...session, state: "unknown" });
          const last = this.db.prepare("SELECT body FROM events WHERE scope=? AND json_extract(body,'$.kind')='turn' ORDER BY seq DESC LIMIT 1").get(session.id);
          const deliveryId: string | undefined = last && JSON.parse(String(last.body)).deliveryId;
          this.append({ scope: session.id, kind: "turn", state: "unknown", deliveryId, text: "工作台在任务执行期间重启。" });
        });
      }
    }
    for (const room of this.rooms()) {
      for (const message of this.inbox(room.id)) {
        if (message.status === "sending") this.saveMessage(room.id, { ...message, status: "unknown" });
      }
    }
  }

  transaction<T>(work: () => T): T {
    if (this.pending) throw new Error("Nested transaction");
    this.db.exec("BEGIN IMMEDIATE");
    const pending: WorkshopEvent[] = [];
    this.pending = pending;
    let result: T;
    try {
      result = work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.pending = undefined;
    }
    pending.forEach(event => this.publish(event));
    return result;
  }

  subscribe(listener: (event: WorkshopEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private publish(event: WorkshopEvent) {
    for (const listener of this.listeners) listener(event);
  }

  append(draft: EventDraft) {
    const at = new Date().toISOString();
    const body = {
      ...draft,
      text: draft.text === undefined ? undefined : safeText(draft.text).slice(0, 64_000),
      conclusion: draft.conclusion && { ...draft.conclusion, text: safeText(draft.conclusion.text).slice(0, 64_000) },
    };
    const result = this.db.prepare("INSERT INTO events(at,scope,key,body) VALUES(?,?,?,?) ON CONFLICT(scope,key) DO NOTHING")
      .run(at, draft.scope, draft.key ?? null, JSON.stringify(body));
    if (!result.changes) return;
    const event = { ...body, at, seq: Number(result.lastInsertRowid) };
    if (this.pending) this.pending.push(event);
    else this.publish(event);
    return event;
  }

  events(after: number, scope?: string) {
    const rows = scope
      ? this.db.prepare("SELECT seq,at,body FROM events WHERE scope=? AND seq>? ORDER BY seq LIMIT 1000").all(scope, after)
      : this.db.prepare("SELECT seq,at,body FROM events WHERE seq>? ORDER BY seq LIMIT 1000").all(after);
    return rows.map(row => ({ ...JSON.parse(String(row.body)), seq: Number(row.seq), at: String(row.at) } as WorkshopEvent));
  }

  deliveryResult(scope: string, deliveryId: string) {
    const events = this.db.prepare(`SELECT seq,body FROM events WHERE scope=? AND json_extract(body,'$.deliveryId')=?
      AND (json_extract(body,'$.kind')='turn' OR json_extract(body,'$.mode')='final') ORDER BY seq DESC`).all(scope, deliveryId)
      .map(row => JSON.parse(String(row.body)) as EventDraft);
    return { end: events.find(event => event.kind === "turn"), text: events.find(event => event.kind === "text")?.text };
  }

  turnInput(scope: string, filter: { deliveryId: string } | { afterRoomTask: number }) {
    const row = "deliveryId" in filter
      ? this.db.prepare(`SELECT at,body FROM events WHERE scope=? AND json_extract(body,'$.kind')='input'
          AND json_extract(body,'$.deliveryId')=? ORDER BY seq LIMIT 1`).get(scope, filter.deliveryId)
      : this.db.prepare(`SELECT at,body FROM events WHERE scope=? AND json_extract(body,'$.kind')='input'
          AND json_extract(body,'$.source')='room-task' AND seq>? ORDER BY seq LIMIT 1`).get(scope, filter.afterRoomTask);
    if (!row) return;
    const text = (JSON.parse(String(row.body)) as EventDraft).text;
    return text ? { text, at: String(row.at) } : undefined;
  }

  lastCompletedRoomOutput(scope: string, startedAfter: number) {
    const row = this.db.prepare(`SELECT body FROM events WHERE scope=? AND seq>? AND json_extract(body,'$.kind') IN ('input','text','turn')
      ORDER BY seq DESC LIMIT 1500`).all(scope, startedAfter).map(value => JSON.parse(String(value.body)) as EventDraft);
    const end = row.findIndex(event => event.kind === "turn");
    if (end < 0 || row[end].state !== "completed") return;
    const sequence = row.slice(end + 1);
    const input = sequence.findIndex(event => event.kind === "input");
    if (input >= 0 && sequence[input].source === "room-task") return sequence.slice(0, input).find(event => event.mode === "final")?.text;
  }

  private read<T>(table: "sessions" | "rooms", id?: string): T[] {
    const rows = id
      ? this.db.prepare(`SELECT body FROM ${table} WHERE id=?`).all(id)
      : this.db.prepare(`SELECT body FROM ${table} ORDER BY rowid DESC`).all();
    return rows.map(row => JSON.parse(String(row.body)) as T);
  }

  private save(table: "sessions" | "rooms", value: { id: string }) {
    this.db.prepare(`INSERT INTO ${table}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`)
      .run(value.id, JSON.stringify(value));
  }

  sessions() { return this.read<Session>("sessions"); }
  session(id: string) { return this.read<Session>("sessions", id)[0]; }
  saveSession(session: Session) { this.save("sessions", session); }
  rooms() { return this.read<Room>("rooms"); }
  room(id: string) { return this.read<Room>("rooms", id)[0]; }
  saveRoom(room: Room) { this.save("rooms", room); }

  inbox(room: string) {
    return this.db.prepare("SELECT body FROM inbox WHERE room=? ORDER BY rowid").all(room)
      .map(row => JSON.parse(String(row.body)) as RoomMessage);
  }

  message(room: string, id: string) {
    const row = this.db.prepare("SELECT body FROM inbox WHERE room=? AND id=?").get(room, id);
    return row ? JSON.parse(String(row.body)) as RoomMessage : undefined;
  }

  saveMessage(room: string, message: RoomMessage) {
    this.db.prepare("INSERT INTO inbox(id,room,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body")
      .run(message.id, room, JSON.stringify(message));
  }

  records(room: string) {
    return this.db.prepare("SELECT body FROM room_records WHERE room=? ORDER BY rowid").all(room)
      .map(row => JSON.parse(String(row.body)) as RoomRecord);
  }

  saveRecord(room: string, record: RoomRecord) {
    this.db.prepare("INSERT INTO room_records(id,room,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body")
      .run(record.id, room, JSON.stringify(record));
  }

  close() { this.db.close(); }
}
