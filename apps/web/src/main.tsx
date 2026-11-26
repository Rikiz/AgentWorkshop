import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { Activity, ArrowUp, Box, Circle, Cpu, Folder, Layers, Plus, RefreshCw, Square, Terminal } from "lucide-react";
import type { Harness, Room, RoomMessage, RoomRecord, Session, TranscriptEntry, WorkshopEvent } from "../../../packages/contracts/src/index.ts";
import "./style.css";

type State = { cwd: string; sessions: Session[]; harnesses: Harness[]; rooms: Room[] };

async function api<T>(url: string, body?: object): Promise<T> {
  const response = await fetch(`/api${url}`, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json", "X-Workshop": "1" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed.");
  return data;
}

function Timeline({ events }: { events: WorkshopEvent[] }) {
  const rows: WorkshopEvent[] = [];
  for (const event of events) {
    const previous = rows.at(-1);
    if (event.kind === "text" && event.mode === "final" && previous?.kind === "text" && previous.mode === "delta") {
      rows[rows.length - 1] = event;
    } else if (event.kind === "text" && event.mode === "delta" && previous?.kind === "text" && previous.mode === "delta") {
      previous.text = (previous.text ?? "") + (event.text ?? "");
    } else rows.push({ ...event });
  }
  return rows.length === 0 ? <div className="empty"><Terminal size={30} /><h2>No activity yet</h2><p>Messages and execution events will appear here.</p></div> :
    <ol className="timeline">{rows.map(event => <li key={event.seq} className={`event event-${event.kind}`}>
      <span className="event-icon">{event.kind === "input" ? <ArrowUp size={14} /> : <Circle size={9} />}</span>
      <div><small>{event.source ?? event.kind}{event.state && ` · ${event.state}`}</small>{event.text && <p>{event.text}</p>}</div>
      <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
    </li>)}</ol>;
}

function RoomPanel({ room, sessions, available, pending, perform, refreshKey, open }: {
  room: Room; sessions: Session[]; available: Harness[]; pending: boolean;
  perform: (work: () => Promise<void>) => Promise<void>; refreshKey: number; open: (id: string) => void;
}) {
  const [inbox, setInbox] = useState<RoomMessage[]>([]);
  const [records, setRecords] = useState<RoomRecord[]>([]);
  const [memberHarness, setMemberHarness] = useState(available[0]?.id ?? "");
  const writable = available.find(harness => harness.id === memberHarness)?.capabilities.includes("workspaceWrite");
  const [action, setAction] = useState<"attach" | "provision" | "finalize" | "assignment" | "decision" | "artifact">();
  const base = `/rooms/${room.id}`;
  const label = (id: string) => sessions.find(session => session.id === id)?.title ?? id;
  useEffect(() => {
    let alive = true;
    void Promise.all([api<RoomMessage[]>(base + "/inbox"), api<RoomRecord[]>(base + "/records")])
      .then(([messages, entries]) => { if (alive) { setInbox(messages); setRecords(entries); } })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [base, refreshKey]);
  const candidates = sessions.filter(session => session.owned && !room.members.includes(session.id) && !["unknown", "running"].includes(session.state));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    let payload: object = fields;
    if (action === "finalize") payload = { result: fields.result, check: { member: fields.member, path: fields.path, expected: fields.expected } };
    let route: string | undefined = action;
    if (action === "assignment" || action === "decision") {
      route = "records";
      payload = { kind: action, text: fields.text, owner: fields.owner || undefined };
    }
    if (action === "artifact") route = "artifacts";
    if (action === "provision") payload = { ...fields, repository: fields.repository || undefined, workspaceWrite: fields.workspaceWrite === "on" };
    void perform(async () => {
      await api(base + "/" + route, payload);
      setAction(undefined);
    });
  }
  return <aside className="room-panel">
    <div className="room-panel-head"><h2>Members</h2><span className="pill">{room.remaining} deliveries left</span></div>
    {room.members.length === 0 && <p>Provision members in separate directories or link existing sessions.</p>}
    <ul className="members">{room.members.map(id => <li key={id}>
      <button className="member-name" onClick={() => open(id)}><Terminal size={14}/>{label(id)}</button>
      <span className="pill">{sessions.find(session => session.id === id)?.state ?? "unknown"}</span>
      {room.phase !== "active" && <button disabled={pending} onClick={() => void perform(async () => { await api(base + "/detach", { member: id }); })}>Unlink</button>}
    </li>)}</ul>
    <div className="room-controls">
      {room.phase === "draft" && <><button onClick={() => setAction("provision")}><Plus size={14}/> Provision member</button>
        <button onClick={() => setAction("attach")} disabled={!candidates.length}>Link session</button></>}
      {room.phase === "active" && <button disabled={pending} onClick={() => void perform(async () => { await api(base + "/review", {}); })}>Review result</button>}
      {room.phase === "review" && <button onClick={() => setAction("finalize")}>Verify artifact</button>}
    </div>
    {action && <form className="room-form" onSubmit={submit}>
      {action === "provision" && <>
        <label>Member title<input name="title" required maxLength={120}/></label>
        <label>Harness<select name="harness" value={memberHarness} onChange={event => setMemberHarness(event.target.value)} required>{available.map(harness => <option key={harness.id} value={harness.id}>{harness.name}</option>)}</select></label>
        <label>Git repository<input name="repository" placeholder="/path/to/repository"/></label>
        {writable && <label className="checkbox"><input name="workspaceWrite" type="checkbox"/> Allow writes in this Git worktree</label>}
      </>}
      {action === "attach" && <label>Session<select name="member" required>{candidates.map(session => <option key={session.id} value={session.id}>{session.title}</option>)}</select></label>}
      {(action === "assignment" || action === "decision" || action === "artifact") && <>
        <label>{action === "assignment" ? "Assignment" : action === "decision" ? "Decision" : "Artifact description"}
          <input name="text" maxLength={action === "artifact" ? 120 : 2000} required/></label>
        {action === "assignment" && <label>Assignee<select name="owner"><option value="">Unassigned</option>
          {room.members.map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>}
        {action === "artifact" && <>
          <label>Artifact owner<select name="member" required>{room.members.map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>
          <label>Artifact path<input name="path" required placeholder="report.md"/></label>
        </>}
      </>}
      {action === "finalize" && <>
        <label>Artifact owner<select name="member" required>{room.snapshot.map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>
        <label>Artifact path<input name="path" required placeholder="report.md"/></label>
        <label>Expected text<input name="expected" required /></label>
        <label>Final result<textarea name="result" required rows={2}/></label>
      </>}
      <div><button type="button" onClick={() => setAction(undefined)}>Cancel</button><button className="primary" disabled={pending}>{action === "attach" ? "Link" : action === "provision" ? "Provision" : action === "finalize" ? "Verify and complete" : "Save"}</button></div>
    </form>}
    <div className="room-result">
      <h2>Task board</h2>
      {records.length > 0 && <ul className="records">{records.map(record => <li key={record.id}>
        <small>{record.kind}{record.kind === "assignment" && ` · ${record.closed ? "closed" : record.owner ? label(record.owner) : "unassigned"}`}</small>
        <p>{record.text}</p>
        {record.kind === "artifact" && <small title={record.sha256}>{label(record.member)} · {record.path} · {record.sha256.slice(0, 12)}</small>}
        {record.kind === "assignment" && !record.closed && room.phase !== "complete" && <button disabled={pending} onClick={() => void perform(
          async () => { await api(base + "/records/close", { record: record.id }); },
        )}>Close assignment</button>}
      </li>)}</ul>}
      {room.phase !== "complete" && <div className="room-controls">
        <button onClick={() => setAction("assignment")}>Add assignment</button>
        <button onClick={() => setAction("decision")}>Record decision</button>
        {!!room.members.length && <button onClick={() => setAction("artifact")}>Share artifact</button>}
      </div>}
    </div>
    {inbox.length > 0 && <details className="inbox"><summary>Durable inbox ({inbox.length})</summary><ul>
      {inbox.map(message => <li key={message.id}><small>{label(message.from)} → {label(message.to)} · {message.delivery} · {message.status}</small><p>{message.text}</p></li>)}
    </ul></details>}
    {room.result && <div className="room-result"><h2>Verified result</h2><p>{room.result}</p></div>}
  </aside>;
}

function App() {
  const [state, setState] = useState<State>({ cwd: "", sessions: [], harnesses: [], rooms: [] });
  const [events, setEvents] = useState<WorkshopEvent[]>([]);
  const [selected, setSelected] = useState("");
  const [comparison, setComparison] = useState("");
  const [transcript, setTranscript] = useState<{ id: string; entries: TranscriptEntry[] }>();
  const [view, setView] = useState<"sessions" | "harnesses" | "rooms">("sessions");
  const [dialog, setDialog] = useState<"session" | "room">();
  const [online, setOnline] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [input, setInput] = useState("");
  const cursor = useRef(0);
  const requests = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  const refresh = async () => {
    const request = ++requests.current;
    const next = await api<State>("/state");
    if (request === requests.current) setState(next);
  };
  useEffect(() => {
    let ws: WebSocket;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let update: ReturnType<typeof setTimeout>;
    function connect() {
      ws = new WebSocket(`ws://${location.host}/api/live?after=${cursor.current}`);
      ws.onopen = () => { setOnline(true); void refresh().catch(() => setError("Cannot reach Workshop.")); };
      ws.onmessage = ({ data }) => {
        const event = JSON.parse(data) as WorkshopEvent;
        if (event.seq <= cursor.current) return;
        cursor.current = event.seq;
        setEvents(existing => [...existing, event]);
        if (["turn", "room", "message", "task"].includes(event.kind)) {
          clearTimeout(update);
          update = setTimeout(() => { void refresh().catch(() => undefined); }, 80);
        }
      };
      ws.onclose = () => {
        if (stop) return;
        setOnline(false);
        timer = setTimeout(connect, 1000);
      };
    }
    void refresh().catch(() => setError("Cannot reach Workshop."));
    connect();
    return () => { stop = true; clearTimeout(timer); clearTimeout(update); ws.close(); };
  }, []);
  const session = state.sessions.find(item => item.id === selected);
  const compared = state.sessions.find(item => item.id === comparison && item.id !== selected);
  const room = state.rooms.find(item => item.id === selected);
  const relevant = events.filter(event => event.scope === selected);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [selected, relevant.length]);
  const available = state.harnesses.filter(harness => harness.capabilities.includes("create"));
  async function perform(work: () => Promise<void>) {
    setPending(true);
    setError("");
    try { await work(); await refresh(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : "Action failed."); }
    finally { setPending(false); }
  }
  function pick(id: string, target: "sessions" | "rooms") {
    setSelected(id); setView(target); setInput(""); setError(""); setTranscript(undefined);
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    void perform(async () => {
      const created = await api<{ id: string }>(dialog === "room" ? "/rooms" : "/sessions", data);
      pick(created.id, dialog === "room" ? "rooms" : "sessions");
      setDialog(undefined);
    });
  }
  const href = session ? `/sessions/${encodeURIComponent(session.id)}` : "";
  function send(event: FormEvent) {
    event.preventDefault();
    const text = input.trim();
    if (!text) return;
    void perform(async () => {
      await api(session ? href + "/input" : `/rooms/${room?.id}/start`, { text });
      setInput("");
    });
  }
  const active = view === "sessions" ? session : view === "rooms" ? room : undefined;

  return <div className="workbench">
    <aside className="sidebar">
      <div className="brand"><span><Box size={20} strokeWidth={2.2} /></span><div>Agent Workshop<small>Local workspace</small></div></div>
      <nav aria-label="Workspace">
        <button className={view === "sessions" ? "current" : ""} onClick={() => setView("sessions")}><Terminal size={17} /> Sessions <span>{state.sessions.length}</span></button>
        <button className={view === "rooms" ? "current" : ""} onClick={() => setView("rooms")}><Layers size={17} /> Rooms <span>{state.rooms.length}</span></button>
        <button className={view === "harnesses" ? "current" : ""} onClick={() => setView("harnesses")}><Cpu size={17} /> Harnesses</button>
      </nav>
      <div className="sidebar-list">
        <div className="section-label">{view === "rooms" ? "Rooms" : "Sessions"}
          <button title={view === "rooms" ? "New room" : "New session"} aria-label={view === "rooms" ? "New room" : "New session"} onClick={() => setDialog(view === "rooms" ? "room" : "session")}><Plus size={16} /></button>
        </div>
        {view === "rooms" ? state.rooms.map(item => <button className={selected === item.id ? "selected" : ""} key={item.id} onClick={() => pick(item.id, "rooms")}><Layers size={15} /><span>{item.title}</span></button>) :
          state.sessions.map(item => <button className={selected === item.id ? "selected" : ""} key={item.id} onClick={() => pick(item.id, "sessions")}><Terminal size={15} /><span>{item.title}</span></button>)}
      </div>
      <div className="connection"><span className={online ? "connected" : ""} />{online ? "Local server connected" : "Connecting to local server"}</div>
    </aside>
    <main>
      <header><div><div className="breadcrumb">Workspace <span>/</span> {view[0].toUpperCase() + view.slice(1)}</div><h1>{active?.title ?? (view === "harnesses" ? "Harnesses" : view === "rooms" ? "Collaboration rooms" : "Session center")}</h1>
        {session && view === "sessions" && <div className="path"><Folder size={14} /><span>{session.cwd}</span></div>}</div>
        <button className="primary" onClick={() => setDialog(view === "rooms" ? "room" : "session")}><Plus size={17}/>{view === "rooms" ? "New room" : "New session"}</button></header>
      {error && <div role="alert" className="error">{error}</div>}
      {view === "harnesses" ? <section className="harnesses" aria-label="Harnesses">
        {state.harnesses.map(harness => <article key={harness.id}><Cpu size={21}/><div><h2>{harness.name}</h2><p>{harness.version ?? (harness.status === "mock" ? "Test adapter" : "Version unavailable")}</p></div><span className="pill">{harness.status}</span><p className="capabilities">{harness.capabilities.join(" · ")}</p>
          {["available", "registered"].includes(harness.status) && <button disabled={pending} onClick={() => void perform(async () => { await api(`/harnesses/${harness.id}/discover`, {}); })}>Discover sessions</button>}</article>)}
        <button disabled={pending} onClick={() => void perform(async () => { await api("/harnesses/scan", {}); })}><RefreshCw size={15}/> Scan local Harnesses</button>
      </section> : active ? <>
        <div className="summary"><Activity size={16}/><strong>Activity</strong><span className="pill">{session && view === "sessions" ? session.state : room?.phase}</span>
          {view === "sessions" && session?.owned && (session.state === "running" ? <button disabled={pending} onClick={() => void perform(async () => { await api(href + "/interrupt", {}); })}><Square size={13}/> Interrupt</button> :
            <button disabled={pending} onClick={() => void perform(async () => { await api(href + "/resume", {}); })}><RefreshCw size={13}/> Resume</button>)}
          {view === "sessions" && session && !session.owned && <span className="muted">Discovered · read-only</span>}
          {view === "sessions" && session && state.harnesses.find(h => h.id === session.harness)?.capabilities.includes("history") &&
            <button disabled={pending} onClick={() => {
              if (transcript?.id === session.id) setTranscript(undefined);
              else void perform(async () => setTranscript({ id: session.id, entries: await api<TranscriptEntry[]>(href + "/history") }));
            }}>{transcript?.id === session.id ? "Workshop activity" : "Native history"}</button>}</div>
        {view === "sessions" && state.sessions.length > 1 && <div className="comparison-control">
          <label htmlFor="comparison">Compare with</label>
          <select id="comparison" value={compared?.id ?? ""} onChange={event => setComparison(event.target.value)}>
            <option value="">Single session</option>
            {state.sessions.filter(item => item.id !== selected).map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </div>}
        <div className={view === "rooms" ? "activity-area with-room" : compared ? "activity-area split" : "activity-area"}>
          <section className="scroll" aria-label="Activity timeline">
            {view === "sessions" && transcript?.id === selected ? transcript.entries.length ?
              <ol className="timeline">{transcript.entries.map((entry, index) => <li className="transcript-entry" key={index}><small>{entry.role}</small><p>{entry.text}</p></li>)}</ol> :
              <div className="empty">No native messages returned.</div> : <Timeline events={relevant}/>}
            <div ref={end}/>
          </section>
          {view === "sessions" && compared && <section className="scroll comparison" aria-label="Compared session">
            <div className="comparison-heading"><Terminal size={15}/><strong>{compared.title}</strong><span className="pill">{compared.state}</span></div>
            <Timeline events={events.filter(event => event.scope === compared.id)}/>
          </section>}
          {view === "rooms" && room && <RoomPanel key={room.id} room={room} sessions={state.sessions} available={available} pending={pending} perform={perform} refreshKey={relevant.at(-1)?.seq ?? 0} open={id => pick(id, "sessions")}/>}
        </div>
        {(view === "rooms" ? room?.phase === "draft" : session?.owned) && <form className="composer" onSubmit={send}>
          <label htmlFor="message">{view === "rooms" ? "Room task" : "Message"}</label>
          <textarea id="message" rows={2} value={input} onChange={event => setInput(event.target.value)} placeholder={view === "rooms" ? "Describe the shared task…" : "Send a message to this session…"} />
          <button className="primary" disabled={pending || !input.trim() || session?.state === "running" || session?.state === "unknown" || (view === "rooms" && (room?.members.length ?? 0) < 2)} type="submit"><ArrowUp size={16}/>{view === "rooms" ? "Start task" : "Send"}</button>
        </form>}
      </> : <section className="empty home"><div className="empty-mark">{view === "rooms" ? <Layers size={28}/> : <Terminal size={28}/>}</div><h2>{view === "rooms" ? "Open a room" : "Open a session"}</h2><p>{view === "rooms" ? "Create a room or choose one from the sidebar." : "Create a session or select one in the sidebar."}</p><button onClick={() => setView("harnesses")}><Cpu size={16}/> View Harnesses</button></section>}
    </main>
    {dialog && <div className="overlay" onClick={() => setDialog(undefined)}><form className="dialog" role="dialog" aria-modal="true" aria-label={dialog === "room" ? "New room" : "New session"} onClick={event => event.stopPropagation()} onSubmit={create} onKeyDown={event => { if (event.key === "Escape") setDialog(undefined); }}>
      <h2>{dialog === "room" ? "New room" : "New session"}</h2>
      <label>Title<input name="title" required maxLength={120} autoFocus placeholder={dialog === "room" ? "Implementation review" : "Explore the workspace"}/></label>
      {dialog === "session" && <><label>Harness<select name="harness" required>{available.map(harness => <option key={harness.id} value={harness.id}>{harness.name}{harness.status === "mock" ? " (test adapter)" : ""}</option>)}</select></label>
        <label>Working directory<input name="cwd" required defaultValue={state.cwd}/></label></>}
      {error && <p role="alert" className="error">{error}</p>}
      <footer><button type="button" onClick={() => setDialog(undefined)}>Cancel</button><button className="primary" disabled={pending}>Create {dialog}</button></footer>
    </form></div>}
  </div>;
}

createRoot(document.getElementById("root")!).render(<App />);
