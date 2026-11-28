import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { Activity, ArrowLeft, ArrowUp, Box, Circle, Cpu, Folder, Layers, Plus, RefreshCw, Square, Terminal } from "lucide-react";
import type { Harness, Room, RoomMessage, RoomRecord, Session, TranscriptEntry, WorkshopEvent } from "../../../packages/contracts/src/index.ts";
import { api } from "./api.ts";
import { DirectoryField } from "./directory.tsx";
import "./style.css";

type State = { cwd: string; sessions: Session[]; harnesses: Harness[]; rooms: Room[] };

const turnLabels = { idle: "空闲", running: "执行中", completed: "已完成", interrupted: "已中断", failed: "失败", unknown: "未知" };
const roomLabels = { draft: "准备中", active: "执行中", stopping: "停止待确认", stopped: "已停止", review: "待复核", complete: "已完成" };
const harnessLabels = { available: "可用", unsupported: "接口不可用", missing: "未发现", mock: "模拟", registered: "待连接" };
const capabilityLabels = {
  list: "查找会话", create: "新建会话", resume: "恢复会话", stream: "实时输出", interrupt: "中断",
  steer: "执行中追加消息", queue: "排队", roomTools: "协作工具", workspaceWrite: "独立工作树写入", history: "原生记录",
};
const deliveryLabels = { manual: "留在收件箱", wake: "空闲时唤醒", steer: "执行中投递" };
const inboxLabels = { pending: "待投递", sending: "投递中", accepted: "已接收", unknown: "未知", cancelled: "已取消" };
const recordLabels = { assignment: "分工", decision: "决策", artifact: "产物" };
const navLabels = { sessions: "会话", rooms: "协作室", harnesses: "本机 Agent" };

function speaker(id: string | undefined, sessions: Session[]) {
  if (id === "user" || id === "room-task") return "用户";
  if (!id || id === "room") return "协作室";
  return sessions.find(session => session.id === id)?.title ?? id;
}

function Timeline({ events, sessions }: { events: WorkshopEvent[]; sessions: Session[] }) {
  const rows: WorkshopEvent[] = [];
  for (const event of events) {
    const previous = rows.at(-1);
    if (event.kind === "text" && event.mode === "final" && previous?.kind === "text" && previous.mode === "delta") {
      rows[rows.length - 1] = event;
    } else if (event.kind === "text" && event.mode === "delta" && previous?.kind === "text" && previous.mode === "delta") {
      previous.text = (previous.text ?? "") + (event.text ?? "");
    } else rows.push({ ...event });
  }
  function source(event: WorkshopEvent) {
    if (event.source) return speaker(event.source, sessions);
    if (event.kind === "input") return "用户";
    if (event.kind === "text" || event.kind === "tool") return speaker(event.scope, sessions);
    return sessions.some(session => session.id === event.scope) ? "会话状态" : "协作室";
  }
  function speakerClass(event: WorkshopEvent) {
    if (event.source === "user" || event.source === "room-task" || event.kind === "input" && !event.source) return "speaker-user";
    if (event.source && event.source !== "room" || event.kind === "text" || event.kind === "tool") return "speaker-agent";
    return "speaker-room";
  }
  return rows.length === 0 ? <div className="empty"><Terminal size={30} /><h2>暂无活动</h2><p>会话消息和执行事件会显示在这里。</p></div> :
    <ol className="timeline">{rows.map(event => <li key={event.seq} className={`event event-${event.kind}`}>
      <span className="event-icon">{event.kind === "input" ? <ArrowUp size={14} /> : <Circle size={9} />}</span>
      <div><small className={speakerClass(event)}>{source(event)}{event.state && ` · ${turnLabels[event.state]}`}</small>{event.text && <p>{event.text}</p>}</div>
      <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
    </li>)}</ol>;
}

function RoomPanel({ room, cwd, sessions, available, pending, perform, refreshKey, open }: {
  room: Room; cwd: string; sessions: Session[]; available: Harness[]; pending: boolean;
  perform: (work: () => Promise<void>) => Promise<void>; refreshKey: number; open: (id: string) => void;
}) {
  const [inbox, setInbox] = useState<RoomMessage[]>([]);
  const [records, setRecords] = useState<RoomRecord[]>([]);
  const [memberHarness, setMemberHarness] = useState(available[0]?.id ?? "");
  const writable = available.find(harness => harness.id === memberHarness)?.capabilities.includes("workspaceWrite");
  const [action, setAction] = useState<"attach" | "provision" | "finalize" | "assignment" | "decision" | "artifact" | "workspace">();
  const base = `/rooms/${room.id}`;
  const label = (id: string) => speaker(id, sessions);
  useEffect(() => {
    let alive = true;
    void Promise.all([api<RoomMessage[]>(base + "/inbox"), api<RoomRecord[]>(base + "/records")])
      .then(([messages, entries]) => { if (alive) { setInbox(messages); setRecords(entries); } })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [base, refreshKey]);
  const candidates = sessions.filter(session => session.owned && session.cwd === room.cwd && !session.workspaceWrite && !room.members.includes(session.id) && !["unknown", "running"].includes(session.state));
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
    if (action === "provision") payload = { ...fields, workspaceWrite: fields.workspaceWrite === "on" };
    void perform(async () => {
      await api(base + "/" + route, payload);
      setAction(undefined);
    });
  }
  return <aside className="room-panel">
    <div className="room-panel-head"><h2>成员</h2><span className="pill">{room.remaining} 次投递剩余</span></div>
    {room.members.length === 0 && <p>成员默认共享协作室目录。需要写入的成员可使用独立 Git worktree。</p>}
    <ul className="members">{room.members.map(id => {
      const member = sessions.find(session => session.id === id);
      return <li key={id}>
      <button className="member-name" onClick={() => open(id)} aria-label={`查看 ${label(id)} 的会话`}>
        <Terminal size={14}/><span>{label(id)}<small>{member?.harness} · {member?.workspaceWrite ? "独立工作树" : "只读"} · 查看会话</small></span>
      </button>
      <span className="pill">{turnLabels[member?.state ?? "unknown"]}</span>
      {!["active", "stopping"].includes(room.phase) && <button disabled={pending} onClick={() => void perform(async () => { await api(base + "/detach", { member: id }); })}>解除关联</button>}
    </li>; })}</ul>
    <div className="room-controls">
      {room.phase === "draft" && (!room.cwd || !room.members.length) &&
        <button onClick={() => setAction("workspace")}><Folder size={14}/> 设置工作目录</button>}
      {room.phase === "draft" && room.cwd && <><button onClick={() => setAction("provision")}><Plus size={14}/> 添加成员</button>
        <button onClick={() => setAction("attach")} disabled={!candidates.length}>关联会话</button></>}
      {["active", "stopping"].includes(room.phase) && <button className="stop-room" disabled={pending} onClick={() => void perform(
        async () => { await api(base + "/stop", {}); },
      )}><Square size={14}/>{room.phase === "stopping" ? "重试停止" : "停止协作室"}</button>}
      {["active", "stopped"].includes(room.phase) && <button disabled={pending} onClick={() => void perform(async () => { await api(base + "/review", {}); })}>复核任务</button>}
      {room.phase === "review" && <button onClick={() => setAction("finalize")}>验证产物</button>}
    </div>
    {action && <form key={action} className="room-form" onSubmit={submit}>
      {action === "workspace" && <DirectoryField initial={room.cwd ?? cwd}/>}
      {action === "provision" && <>
        <label>成员名称<input name="title" required maxLength={120}/></label>
        <label>Agent<select name="harness" value={memberHarness} onChange={event => setMemberHarness(event.target.value)} required>{available.map(harness => <option key={harness.id} value={harness.id}>{harness.name}</option>)}</select></label>
        <p className="path"><Folder size={14}/><span>{room.cwd}</span></p>
        {writable && <label className="checkbox"><input name="workspaceWrite" type="checkbox"/> 允许写入独立 Git worktree</label>}
      </>}
      {action === "attach" && <label>会话<select name="member" required>{candidates.map(session => <option key={session.id} value={session.id}>{session.title}</option>)}</select></label>}
      {(action === "assignment" || action === "decision" || action === "artifact") && <>
        <label>{action === "assignment" ? "分工" : action === "decision" ? "决策" : "产物说明"}
          <input name="text" maxLength={action === "artifact" ? 120 : 2000} required/></label>
        {action === "assignment" && <label>负责人<select name="owner"><option value="">未分配</option>
          {room.members.map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>}
        {action === "artifact" && <>
          <label>产物所属成员<select name="member" required>{room.members.map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>
          <label>产物相对路径<input name="path" required placeholder="report.md"/></label>
        </>}
      </>}
      {action === "finalize" && <>
        <label>产物所属成员<select name="member" required>{room.snapshot.map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>
        <label>产物相对路径<input name="path" required placeholder="report.md"/></label>
        <label>预期内容<input name="expected" required /></label>
        <label>最终结果<textarea name="result" required rows={2}/></label>
      </>}
      <div><button type="button" onClick={() => setAction(undefined)}>取消</button><button className="primary" disabled={pending}>{action === "attach" ? "关联" : action === "provision" ? "添加" : action === "finalize" ? "验证并完成" : "保存"}</button></div>
    </form>}
    <div className="room-result">
      <h2>任务看板</h2>
      {records.length > 0 && <ul className="records">{records.map(record => <li key={record.id}>
        <small>{recordLabels[record.kind]}{record.kind === "assignment" && ` · ${record.closed ? "已完成" : record.owner ? label(record.owner) : "未分配"}`}</small>
        <p>{record.text}</p>
        {record.kind === "artifact" && <small title={record.sha256}>{label(record.member)} · {record.path} · {record.sha256.slice(0, 12)}</small>}
        {record.kind === "assignment" && !record.closed && room.phase !== "complete" && <button disabled={pending} onClick={() => void perform(
          async () => { await api(base + "/records/close", { record: record.id }); },
        )}>完成分工</button>}
      </li>)}</ul>}
      {room.phase !== "complete" && <div className="room-controls">
        <button onClick={() => setAction("assignment")}>添加分工</button>
        <button onClick={() => setAction("decision")}>记录决策</button>
        {!!room.members.length && <button onClick={() => setAction("artifact")}>共享产物</button>}
      </div>}
    </div>
    {inbox.length > 0 && <details className="inbox"><summary>收件箱（{inbox.length}）</summary><ul>
      {inbox.map(message => <li key={message.id}><small>{label(message.from)} → {label(message.to)} · {deliveryLabels[message.delivery]} · {inboxLabels[message.status]}</small><p>{message.text}</p>{message.detail && <small>{message.detail}</small>}</li>)}
    </ul></details>}
    {room.result && <div className="room-result"><h2>已验证结果</h2><p>{room.result}</p></div>}
  </aside>;
}

function App() {
  const [state, setState] = useState<State>({ cwd: "", sessions: [], harnesses: [], rooms: [] });
  const [events, setEvents] = useState<WorkshopEvent[]>([]);
  const [selected, setSelected] = useState("");
  const [returnRoom, setReturnRoom] = useState<string>();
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
      ws.onopen = () => { setOnline(true); void refresh().catch(() => setError("无法连接本地服务。")); };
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
    void refresh().catch(() => setError("无法连接本地服务。"));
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
    catch (problem) { setError(problem instanceof Error ? problem.message : "操作失败。"); }
    finally { setPending(false); }
  }
  function pick(id: string, target: "sessions" | "rooms", fromRoom?: string) {
    setReturnRoom(fromRoom);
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
      <div className="brand"><span><Box size={20} strokeWidth={2.2} /></span><div>Agent Workshop<small>本地工作台</small></div></div>
      <nav aria-label="工作台">
        <button className={view === "sessions" ? "current" : ""} onClick={() => setView("sessions")}><Terminal size={17} /> 会话 <span>{state.sessions.length}</span></button>
        <button className={view === "rooms" ? "current" : ""} onClick={() => setView("rooms")}><Layers size={17} /> 协作室 <span>{state.rooms.length}</span></button>
        <button className={view === "harnesses" ? "current" : ""} onClick={() => setView("harnesses")}><Cpu size={17} /> 本机 Agent</button>
      </nav>
      <div className="sidebar-list">
        <div className="section-label">{view === "rooms" ? "协作室" : "会话"}
          <button title={view === "rooms" ? "新建协作室" : "新建会话"} aria-label={view === "rooms" ? "新建协作室" : "新建会话"} onClick={() => setDialog(view === "rooms" ? "room" : "session")}><Plus size={16} /></button>
        </div>
        {view === "rooms" ? state.rooms.map(item => <button className={selected === item.id ? "selected" : ""} key={item.id} onClick={() => pick(item.id, "rooms")}><Layers size={15} /><span>{item.title}</span></button>) :
          state.sessions.map(item => <button className={selected === item.id ? "selected" : ""} key={item.id} onClick={() => pick(item.id, "sessions")}><Terminal size={15} /><span>{item.title}</span></button>)}
      </div>
      <div className="connection"><span className={online ? "connected" : ""} />{online ? "本地服务已连接" : "正在连接本地服务"}</div>
    </aside>
    <main>
      <header><div><div className="breadcrumb">工作台 <span>/</span> {navLabels[view]}</div><h1>{active?.title ?? (view === "harnesses" ? "本机 Agent" : view === "rooms" ? "协作室" : "会话中心")}</h1>
        {(view === "sessions" && session?.cwd || view === "rooms" && room?.cwd) &&
          <div className="path"><Folder size={14}/><span>{view === "rooms" ? room?.cwd : session?.cwd}</span></div>}
        {view === "sessions" && session && returnRoom && <button className="return-room" onClick={() => pick(returnRoom, "rooms")}><ArrowLeft size={14}/> 返回协作室</button>}</div>
        <button className="primary" onClick={() => setDialog(view === "rooms" ? "room" : "session")}><Plus size={17}/>{view === "rooms" ? "新建协作室" : "新建会话"}</button></header>
      {error && <div role="alert" className="error">{error}</div>}
      {view === "harnesses" ? <section className="harnesses" aria-label="本机 Agent">
        {state.harnesses.map(harness => <article key={harness.id}><Cpu size={21}/><div><h2>{harness.name}</h2><p>{harness.version ?? (harness.status === "mock" ? "测试适配器" : "版本未知")}</p></div><span className="pill">{harnessLabels[harness.status]}</span>
          <p className="capabilities">{harness.capabilities.map(capability => capabilityLabels[capability]).join(" · ") || harness.reason}</p>
          {["available", "registered"].includes(harness.status) && <button disabled={pending} onClick={() => void perform(async () => { await api(`/harnesses/${harness.id}/discover`, {}); })}>查找会话</button>}</article>)}
        <button disabled={pending} onClick={() => void perform(async () => { await api("/harnesses/scan", {}); })}><RefreshCw size={15}/> 扫描本机 Agent</button>
      </section> : active ? <>
        <div className="summary"><Activity size={16}/><strong>活动</strong><span className="pill">{session && view === "sessions" ? turnLabels[session.state] : room && roomLabels[room.phase]}</span>
          {view === "sessions" && session?.owned && (session.state === "running" ? <button disabled={pending} onClick={() => void perform(async () => { await api(href + "/interrupt", {}); })}><Square size={13}/> 中断</button> :
            <button disabled={pending} onClick={() => void perform(async () => { await api(href + "/resume", {}); })}><RefreshCw size={13}/> 恢复</button>)}
          {view === "sessions" && session && !session.owned && <span className="muted">已发现 · 只读</span>}
          {view === "sessions" && session && state.harnesses.find(h => h.id === session.harness)?.capabilities.includes("history") &&
            <button disabled={pending} onClick={() => {
              if (transcript?.id === session.id) setTranscript(undefined);
              else void perform(async () => setTranscript({ id: session.id, entries: await api<TranscriptEntry[]>(href + "/history") }));
            }}>{transcript?.id === session.id ? "工作台活动" : "原生记录"}</button>}</div>
        {view === "sessions" && state.sessions.length > 1 && <div className="comparison-control">
          <label htmlFor="comparison">对照会话</label>
          <select id="comparison" value={compared?.id ?? ""} onChange={event => setComparison(event.target.value)}>
            <option value="">仅显示当前会话</option>
            {state.sessions.filter(item => item.id !== selected).map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </div>}
        <div className={view === "rooms" ? "activity-area with-room" : compared ? "activity-area split" : "activity-area"}>
          <section className="scroll" aria-label="活动时间线">
            {view === "sessions" && transcript?.id === selected ? transcript.entries.length ?
              <ol className="timeline">{transcript.entries.map((entry, index) => <li className="transcript-entry" key={index}><small>{entry.role === "user" ? "用户" : session?.title ?? "Agent"}</small><p>{entry.text}</p></li>)}</ol> :
              <div className="empty">暂无原生会话消息。</div> : <Timeline events={relevant} sessions={state.sessions}/>}
            <div ref={end}/>
          </section>
          {view === "sessions" && compared && <section className="scroll comparison" aria-label="对照会话">
            <div className="comparison-heading"><Terminal size={15}/><strong>{compared.title}</strong><span className="pill">{turnLabels[compared.state]}</span></div>
            <Timeline events={events.filter(event => event.scope === compared.id)} sessions={state.sessions}/>
          </section>}
          {view === "rooms" && room && <RoomPanel key={room.id} room={room} cwd={state.cwd} sessions={state.sessions} available={available} pending={pending} perform={perform} refreshKey={relevant.at(-1)?.seq ?? 0} open={id => pick(id, "sessions", room.id)}/>}
        </div>
        {(view === "rooms" ? room?.phase === "draft" : session?.owned) && <form className="composer" onSubmit={send}>
          <label htmlFor="message">{view === "rooms" ? "协作任务" : "消息"}</label>
          <textarea id="message" rows={2} value={input} onChange={event => setInput(event.target.value)} placeholder={view === "rooms" ? "描述你希望成员共同完成的任务…" : "输入要发给此会话的消息…"} />
          <button className="primary" disabled={pending || !input.trim() || session?.state === "running" || session?.state === "unknown" || (view === "rooms" && (!room?.cwd || room.members.length < 2))} type="submit"><ArrowUp size={16}/>{view === "rooms" ? "开始任务" : "发送"}</button>
        </form>}
      </> : <section className="empty home"><div className="empty-mark">{view === "rooms" ? <Layers size={28}/> : <Terminal size={28}/>}</div><h2>{view === "rooms" ? "打开协作室" : "打开会话"}</h2><p>{view === "rooms" ? "新建协作室，或从侧栏选择已有协作室。" : "新建会话，或从侧栏选择已有会话。"}</p><button onClick={() => setView("harnesses")}><Cpu size={16}/> 查看本机 Agent</button></section>}
    </main>
    {dialog && <div className="overlay" onClick={() => setDialog(undefined)}><form className="dialog" role="dialog" aria-modal="true" aria-label={dialog === "room" ? "新建协作室" : "新建会话"} onClick={event => event.stopPropagation()} onSubmit={create} onKeyDown={event => { if (event.key === "Escape") setDialog(undefined); }}>
      <h2>{dialog === "room" ? "新建协作室" : "新建会话"}</h2>
      <label>名称<input name="title" required maxLength={120} autoFocus placeholder={dialog === "room" ? "实现复核" : "查看项目目录"}/></label>
      {dialog === "session" && <><label>Agent<select name="harness" required>{available.map(harness => <option key={harness.id} value={harness.id}>{harness.name}{harness.status === "mock" ? "（测试适配器）" : ""}</option>)}</select></label>
        </>}
      <DirectoryField initial={state.cwd}/>
      {error && <p role="alert" className="error">{error}</p>}
      <footer><button type="button" onClick={() => setDialog(undefined)}>取消</button><button className="primary" disabled={pending}>{dialog === "room" ? "创建协作室" : "创建会话"}</button></footer>
    </form></div>}
  </div>;
}

createRoot(document.getElementById("root")!).render(<App />);
