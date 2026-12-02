import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Activity, ArrowDown, ArrowLeft, ArrowUp, Box, Cpu, Folder, Layers, ListChecks, Plus, RefreshCw, Square, Terminal } from "lucide-react";
import type { Harness, Room, RoomMessage, RoomReadiness, RoomRecord, RoomTaskMode, Session, TranscriptEntry, WorkshopEvent } from "../../../packages/contracts/src/index.ts";
import { api } from "./api.ts";
import { Avatar, AvatarPicker, avatarStorageKey, loadAvatarPreferences, resolveAgentAvatars, type AvatarPreferences } from "./avatars.tsx";
import { DirectoryField } from "./directory.tsx";
import { MessageMarkdown } from "./markdown.tsx";
import { roomTimeline } from "./room-timeline.ts";
import "./style.css";

type State = { cwd: string; sessions: Session[]; harnesses: Harness[]; rooms: Room[]; roomReadiness: Record<string, RoomReadiness> };

const turnLabels = { idle: "空闲", running: "执行中", completed: "已完成", interrupted: "已中断", failed: "失败", unknown: "未知" };
const roomLabels = { draft: "准备中", active: "执行中", stopping: "停止待确认", stopped: "已停止", review: "待复核", complete: "已完成" };
const harnessLabels = { available: "可用", unsupported: "接口不可用", missing: "未发现", mock: "模拟", registered: "待连接" };
const capabilityLabels = {
  list: "查找会话", create: "新建会话", resume: "恢复会话", stream: "实时输出", interrupt: "中断",
  steer: "执行中追加消息", queue: "排队", roomTools: "协作工具", workspaceWrite: "独立工作树写入", history: "原生记录",
};
const deliveryLabels = { manual: "留在收件箱", wake: "空闲时唤醒", steer: "执行中投递" };
const inboxLabels = { pending: "待投递", sending: "投递中", accepted: "Agent 接口已接收", unknown: "未知", cancelled: "已取消" };
const checkpointLabels = { findings: "独立调查", "peer-review": "交叉复核", revision: "修订", summary: "汇总结论" };
const recordLabels = { assignment: "分工", decision: "决策", artifact: "产物" };
const navLabels = { sessions: "会话", rooms: "协作室", harnesses: "本机 Agent", todos: "待处理" };

function speaker(id: string | undefined, sessions: Session[]) {
  if (id === "user" || id === "room-task") return "用户";
  if (!id || id === "room") return "协作室";
  return sessions.find(session => session.id === id)?.title ?? id;
}

type AgentAvatars = ReturnType<typeof resolveAgentAvatars>;

function Timeline({ events, sessions, avatars, lead, open }: {
  events: WorkshopEvent[]; sessions: Session[]; avatars: AgentAvatars; lead?: string; open?: (id: string) => void;
}) {
  const rows: WorkshopEvent[] = [];
  for (const event of events) {
    const previous = rows.at(-1);
    if (event.kind === "text" && event.mode === "final" && previous?.kind === "text" && previous.mode === "delta") {
      rows[rows.length - 1] = event;
    } else if (event.kind === "text" && event.mode === "delta" && previous?.kind === "text" && previous.mode === "delta") {
      previous.text = (previous.text ?? "") + (event.text ?? "");
    } else rows.push({ ...event });
  }
  return rows.length === 0 ? <div className="empty"><Terminal size={30} /><h2>暂无活动</h2><p>会话消息和执行事件会显示在这里。</p></div> :
    <ol className="timeline">{rows.map(event => {
      const user = event.source === "user" || event.source === "room-task" || event.kind === "input" && !event.source;
      const agent = user || event.source === "room" || event.conclusion ? undefined
        : sessions.find(session => session.id === (event.source ?? event.scope));
      const label = user ? "用户" : agent ? event.kind === "turn" && !event.source ? "会话状态" : agent.title : "调度器";
      return <li key={event.seq} className={`event event-${event.kind}`}>
        <Avatar name={user ? "user" : agent ? avatars.get(agent.id) ?? "robot" : "scheduler"}/>
        {event.conclusion ? <article id="room-conclusion" className="room-conclusion" tabIndex={-1}>
          <h2>{event.conclusion.state === "final" ? "统一结论" : "统一结论草稿"}</h2>
          {event.text && <small>{event.text}</small>}
          <MessageMarkdown text={event.conclusion.text}/>
        </article> : <div>
          <div className="event-speaker">
            <small className={user ? "speaker-user" : agent ? "speaker-agent" : "speaker-room"}>{label}{event.state && ` · ${turnLabels[event.state]}`}</small>
            {agent && agent.id === lead && <span className="lead-label">主 Agent</span>}
            {open && agent && event.source && <button className="inline-link" onClick={() => open(agent.id)}>查看会话</button>}
          </div>
          {event.text && <MessageMarkdown text={event.text}/>}
        </div>}
        <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
      </li>;
    })}</ol>;
}

function TimelineScroll({ latest, layout, children }: { latest: string; layout?: string; children: ReactNode }) {
  const scroll = useRef<HTMLElement>(null);
  const following = useRef(true);
  const [unseen, setUnseen] = useState(false);
  function jump() {
    const section = scroll.current;
    if (section) section.scrollTop = section.scrollHeight;
    following.current = true;
    setUnseen(false);
  }
  useLayoutEffect(() => {
    if (following.current) jump();
    else setUnseen(true);
  }, [latest]);
  useLayoutEffect(() => {
    if (following.current) jump();
  }, [layout]);
  return <div className="timeline-pane">
    <section ref={scroll} className="scroll" aria-label="活动时间线" tabIndex={0} onScroll={event => {
      const section = event.currentTarget;
      following.current = section.scrollHeight - section.clientHeight - section.scrollTop < 80;
      if (following.current) setUnseen(false);
    }}>{children}</section>
    {unseen && <button className="jump-latest" onClick={jump}><ArrowDown size={15}/>有新活动 · 跳到最新</button>}
  </div>;
}

function useRoomResource<T>(path: string, refreshKey: number) {
  const [data, setData] = useState<T>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    void api<T>(path).then(result => {
      if (alive) { setData(result); setError(""); }
    }, problem => {
      if (alive) setError(problem instanceof Error ? problem.message : "加载失败。");
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [path, refreshKey, attempt]);
  return { data, loading, error, retry: () => setAttempt(value => value + 1) };
}

function ResourceStatus({ resource, empty }: {
  resource: { data?: unknown[]; loading: boolean; error: string; retry: () => void }; empty: string;
}) {
  if (resource.error) return <p role="alert" className="resource-status">{resource.error}{resource.data && " · 正在显示上次加载的内容。"}
    <button disabled={resource.loading} onClick={resource.retry}>重试</button></p>;
  if (resource.loading && !resource.data) return <p role="status">正在加载…</p>;
  if (resource.data?.length === 0) return <p>{empty}</p>;
  return null;
}

function RoomPanel({ room, readiness, cwd, sessions, available, assignedSessions, pending, perform, refreshKey, open, clone, focusTarget, taskMode, avatars }: {
  room: Room; cwd: string; sessions: Session[]; available: Harness[]; pending: boolean;
  assignedSessions: Set<string>; clone: (trigger: HTMLElement) => void;
  readiness?: RoomReadiness; perform: (work: () => Promise<void>) => Promise<void>;
  refreshKey: number; open: (id: string) => void; focusTarget?: string; taskMode: RoomTaskMode; avatars: AgentAvatars;
}) {
  const [recoveryMode, setRecoveryMode] = useState<"analysis" | "code">(room.workflow?.mode ?? "analysis");
  const [memberHarness, setMemberHarness] = useState(available[0]?.id ?? "");
  const writable = available.find(harness => harness.id === memberHarness)?.capabilities.includes("workspaceWrite");
  const [action, setAction] = useState<"attach" | "provision" | "finalize" | "assignment" | "decision" | "artifact" | "workspace">();
  const [artifact, setArtifact] = useState<Extract<RoomRecord, { kind: "artifact" }>>();
  const verification = useRef<HTMLFormElement>(null);
  const lastFocus = useRef<string>(undefined);
  const base = `/rooms/${room.id}`;
  const label = (id: string) => speaker(id, sessions);
  const inbox = useRoomResource<RoomMessage[]>(base + "/inbox", refreshKey);
  const records = useRoomResource<RoomRecord[]>(base + "/records", refreshKey);
  const mayReview = room.phase === "stopped" || room.phase === "active" && (!room.workflow || !!room.workflow.blocked);
  const mayVerify = room.phase === "review" && room.workflow?.mode !== "analysis";
  const openAssignments = readiness?.openAssignments ?? [];
  const maySetLead = room.phase === "draft" && taskMode !== "manual";
  const lead = room.workflow?.lead ?? (maySetLead ? room.preferredLead : undefined);
  useEffect(() => {
    if (!focusTarget || focusTarget === lastFocus.current) return;
    const control = document.getElementById(focusTarget);
    if (control) { control.focus(); lastFocus.current = focusTarget; }
  }, [focusTarget, records.data]);
  useEffect(() => {
    if (action === "finalize") verification.current?.querySelector<HTMLInputElement>('[name="expected"]')?.focus();
  }, [action, artifact]);
  const candidates = sessions.filter(session => session.owned && session.cwd === room.cwd && !session.workspaceWrite && !assignedSessions.has(session.id) && !["unknown", "running"].includes(session.state));
  function verify(entry?: Extract<RoomRecord, { kind: "artifact" }>) {
    setArtifact(entry);
    setAction("finalize");
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    let payload: object = fields;
    if (action === "finalize") payload = { result: fields.result, check: { member: fields.member, path: fields.path, expected: fields.expected, sha256: artifact?.sha256 } };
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
    {maySetLead && room.members.length > 0 && <div className="room-lead-control">
      <label htmlFor="room-lead">选择主 Agent</label>
      <select id="room-lead" aria-describedby="room-lead-hint" disabled={pending} value={room.preferredLead ?? ""} onChange={event => {
        const member = event.target.value || null;
        void perform(async () => { await api(base + "/lead", { member }); });
      }}>
        <option value="">自动选择</option>
        {room.members.map(id => <option key={id} value={id}>
          {label(id)}{taskMode === "code" && (sessions.find(session => session.id === id)?.workspaceWrite ? " · 可写" : " · 只读")}
        </option>)}
      </select>
      <small id="room-lead-hint">启动后由该成员负责修订和汇总。</small>
    </div>}
    <ul className="members">{room.members.map(id => {
      const member = sessions.find(session => session.id === id);
      return <li key={id} className="member-row"><div>
      <button className="member-name" onClick={() => open(id)} aria-label={`查看 ${label(id)} 的会话`}
        aria-describedby={id === lead ? "room-member-lead" : undefined}>
        <Avatar name={avatars.get(id) ?? "robot"}/><span>
          <span className="member-identity">{label(id)}{id === lead && <span id="room-member-lead" className="lead-label">主 Agent</span>}</span>
          <small>{member?.harness} · {member?.workspaceWrite ? "独立工作树" : "只读"} · 查看会话</small>
        </span>
      </button>
      <span className="pill">{turnLabels[member?.state ?? "unknown"]}</span>
      {!["active", "stopping"].includes(room.phase) && <button disabled={pending} onClick={() => void perform(async () => { await api(base + "/detach", { member: id }); })}>解除关联</button>}
      </div>
      {room.stopFailures?.includes(id) && <div className="stop-failure">
        <span>停止待确认</span>
        <button id={`room-stop-${id}`} disabled={pending} onClick={() => void perform(async () => { await api(base + "/stop", { member: id }); })}>重试停止此成员</button>
      </div>}
    </li>; })}</ul>
    <div className="room-controls">
      {room.cwd && <button disabled={pending} onClick={event => clone(event.currentTarget)}>复制协作室</button>}
      {room.phase === "draft" && (!room.cwd || !room.members.length) &&
        <button onClick={() => setAction("workspace")}><Folder size={14}/> 设置工作目录</button>}
      {room.phase === "draft" && room.cwd && <><button onClick={() => setAction("provision")}><Plus size={14}/> 添加成员</button>
        <button onClick={() => setAction("attach")} disabled={!candidates.length}>关联会话</button></>}
      {["active", "stopping"].includes(room.phase) && <button className="stop-room" disabled={pending} onClick={() => void perform(
        async () => { await api(base + "/stop", {}); },
      )}><Square size={14}/>{room.phase === "stopping" ? "重试全部停止" : "停止协作室"}</button>}
      {room.phase === "active" && (!room.workflow || room.workflow.blocked) && <>
        {(!room.workflow || room.workflow.stage === "findings") && <label className="task-mode">恢复方式
          <select value={recoveryMode} onChange={event => setRecoveryMode(event.target.value === "code" ? "code" : "analysis")}>
            <option value="analysis">分析与汇总</option><option value="code">代码任务与产物验证</option>
          </select>
        </label>}
        <button id="room-recover" disabled={pending} onClick={() => void perform(async () => {
          await api(base + "/recover", !room.workflow || room.workflow.stage === "findings" ? { mode: recoveryMode } : {});
        })}>{room.workflow ? "恢复当前检查点" : "继续协作并汇总"}</button>
      </>}
      {mayReview && <button id="room-review" disabled={pending || !!readiness?.review.length} aria-describedby={readiness?.review.length ? "review-blockers" : undefined}
        onClick={() => void perform(async () => { await api(base + "/review", {}); })}>复核任务</button>}
      {mayVerify && <button disabled={!!openAssignments.length} aria-describedby={openAssignments.length ? "assignment-blockers" : undefined} onClick={() => verify()}>验证产物</button>}
    </div>
    {mayReview && !!readiness?.review.length && <ul id="review-blockers" className="blockers">{readiness.review.map(item => <li key={item}>{item}</li>)}</ul>}
    {room.phase === "review" && openAssignments.length > 0 &&
      <div id="assignment-blockers" className="assignment-blockers">
        <strong>请先完成 {openAssignments.length} 项分工</strong>
        <ul>{openAssignments.map(item => <li key={item.id}><a href={`#room-assignment-${item.id}`}>{item.text}</a></li>)}</ul>
      </div>}
    {action && <form ref={verification} key={action === "finalize" ? artifact?.id ?? action : action} className="room-form" onSubmit={submit}>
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
        {artifact ? <>
          <input type="hidden" name="member" value={artifact.member}/>
          <input type="hidden" name="path" value={artifact.path}/>
          <dl className="artifact-verification"><div><dt>产物所属成员</dt><dd>{label(artifact.member)}</dd></div>
            <div><dt>产物相对路径</dt><dd>{artifact.path}</dd></div><div><dt>SHA-256</dt><dd><code>{artifact.sha256}</code></dd></div></dl>
        </> : <>
          <label>产物所属成员<select name="member" required>{room.snapshot.map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>
          <label>产物相对路径<input name="path" required placeholder="report.md"/></label>
        </>}
        <label>预期内容<input name="expected" required /></label>
        <label>最终结果<textarea name="result" required rows={4} defaultValue={room.workflow?.draft}/></label>
      </>}
      <div><button type="button" onClick={() => { setArtifact(undefined); setAction(undefined); }}>取消</button><button className="primary" disabled={pending || action === "finalize" && !!openAssignments.length}>{action === "attach" ? "关联" : action === "provision" ? "添加" : action === "finalize" ? "验证并完成" : "保存"}</button></div>
    </form>}
    <div className="room-result">
      <h2>任务看板</h2>
      <ResourceStatus resource={records} empty="暂无分工、决策或产物。"/>
      {!!records.data?.length && <ul className="records">{records.data.map(record => <li key={record.id}>
        <small>{recordLabels[record.kind]}{record.kind === "assignment" && ` · ${record.closed ? "已完成" : record.owner ? label(record.owner) : "未分配"}`}</small>
        <p>{record.text}</p>
        {record.kind === "artifact" && <><small title={record.sha256}>{label(record.member)} · {record.path} · {record.sha256.slice(0, 12)}</small>
          {mayVerify && room.snapshot.includes(record.member) && <button disabled={!!openAssignments.length} aria-describedby={openAssignments.length ? "assignment-blockers" : undefined} onClick={() => verify(record)}>验证此产物</button>}</>}
        {record.kind === "assignment" && !record.closed && room.phase !== "complete" && <button id={`room-assignment-${record.id}`} disabled={pending} onClick={() => void perform(
          async () => { await api(base + "/records/close", { record: record.id }); },
        )}>完成分工</button>}
      </li>)}</ul>}
      {room.phase !== "complete" && <div className="room-controls">
        <button onClick={() => setAction("assignment")}>添加分工</button>
        <button onClick={() => setAction("decision")}>记录决策</button>
        {!!room.members.length && <button onClick={() => setAction("artifact")}>共享产物</button>}
      </div>}
    </div>
    <details className="inbox" open={!inbox.data?.length || !!inbox.error}><summary>收件箱{inbox.data?.length ? `（${inbox.data.length}）` : ""}</summary>
      <ResourceStatus resource={inbox} empty="暂无协作消息。"/>
      {!!inbox.data?.length && <ul>{inbox.data.map(message => <li key={message.id}><small>{label(message.from)} → {label(message.to)} · {message.acknowledgedAt ? "对方已确认" : inboxLabels[message.status]}{message.readAt && !message.acknowledgedAt && " · 对方已读取收件箱"}</small>
      {message.checkpoint ? <p>{checkpointLabels[message.checkpoint]}</p> : <MessageMarkdown text={message.text}/>}
      {!message.checkpoint && <small>{deliveryLabels[message.delivery]}</small>}{message.detail && <small>{message.detail}</small>}</li>)}
    </ul>}</details>
    {room.workflow?.blocked && Object.keys(room.workflow.findings).length > 0 &&
      <details className="inbox"><summary>查看阶段性发现和复核</summary>
        {Object.entries(room.workflow.findings).map(([id, text]) => <div key={id}>
          <h3>{label(id)}</h3><MessageMarkdown text={text}/>
          {room.workflow?.reviews[id] && <MessageMarkdown text={room.workflow.reviews[id]}/>}
        </div>)}
      </details>}

  </aside>;
}

function App() {
  const [state, setState] = useState<State>({ cwd: "", sessions: [], harnesses: [], rooms: [], roomReadiness: {} });
  const [events, setEvents] = useState<WorkshopEvent[]>([]);
  const [selected, setSelected] = useState("");
  const [returnRoom, setReturnRoom] = useState<string>();
  const [comparison, setComparison] = useState("");
  const [transcript, setTranscript] = useState<{ id: string; entries: TranscriptEntry[] }>();
  const [view, setView] = useState<keyof typeof navLabels>("sessions");
  const [sessionFilter, setSessionFilter] = useState("");
  const [roomTab, setRoomTab] = useState<"activity" | "details">("activity");
  const [focusTarget, setFocusTarget] = useState<string>();
  const [dialog, setDialog] = useState<"session" | "room">();
  const [cloneSource, setCloneSource] = useState<Room>();
  const modal = useRef<HTMLDialogElement>(null);
  const dialogTrigger = useRef<HTMLElement>(undefined);
  const [online, setOnline] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    try { return JSON.parse(sessionStorage.getItem("workshop.drafts") ?? "{}"); }
    catch { return {}; }
  });
  const [avatarPreferences, setAvatarPreferences] = useState(loadAvatarPreferences);
  const [taskMode, setTaskMode] = useState<RoomTaskMode>("analysis");
  const cursor = useRef(0);
  const requests = useRef(0);
  useEffect(() => {
    try { sessionStorage.setItem("workshop.drafts", JSON.stringify(drafts)); }
    catch { /* Drafts remain available in memory if browser storage is unavailable. */ }
  }, [drafts]);
  useEffect(() => {
    try { localStorage.setItem(avatarStorageKey, JSON.stringify(avatarPreferences)); }
    catch { /* Avatar preferences remain available in memory. */ }
  }, [avatarPreferences]);
  useLayoutEffect(() => {
    if (!dialog) return;
    const element = modal.current;
    element?.showModal();
    element?.querySelector<HTMLInputElement>('[name="title"]')?.focus();
    return () => {
      element?.close();
      dialogTrigger.current?.focus();
    };
  }, [dialog]);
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
        if (["turn", "room", "message", "task", "conclusion"].includes(event.kind)) {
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
  const roomGroups = new Map<string | undefined, Room[]>();
  for (const item of state.rooms) {
    const group = roomGroups.get(item.cwd);
    if (group) group.push(item);
    else roomGroups.set(item.cwd, [item]);
  }
  const assignedSessions = new Set(state.rooms.flatMap(item => item.members));
  const agentAvatars = useMemo(() => resolveAgentAvatars(state.sessions, state.rooms, avatarPreferences), [state.sessions, state.rooms, avatarPreferences]);
  const sessionRoom = session && state.rooms.find(item => item.members.includes(session.id));
  const sessionAvatar = session && (agentAvatars.get(session.id) ?? "robot");
  const sessionLead = state.rooms.find(item => item.id === returnRoom)?.workflow?.lead ?? sessionRoom?.workflow?.lead;
  const reservedAvatars = new Set(sessionRoom?.members.flatMap(id => {
    const preference = avatarPreferences[id];
    return id !== session?.id && preference && agentAvatars.get(id) === preference ? [preference] : [];
  }));
  function changeAvatar(id: string, value?: AvatarPreferences[string]) {
    setAvatarPreferences(current => {
      const next = { ...current };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }
  const readiness = room && state.roomReadiness[room.id];
  const input = drafts[selected] ?? "";
  const available = state.harnesses.filter(harness => harness.capabilities.includes("create"));
  const visibleSessions = state.sessions.filter(item => {
    const harness = state.harnesses.find(candidate => candidate.id === item.harness)?.name ?? item.harness;
    return [item.title, item.cwd, harness].some(value => value.toLowerCase().includes(sessionFilter.trim().toLowerCase()));
  });
  const todoGroups = state.rooms.flatMap(item => {
    const status = state.roomReadiness[item.id];
    const stops = (item.stopFailures ?? []).map(id => ({ focus: `room-stop-${id}`, label: `重试停止 ${speaker(id, state.sessions)}` }));
    const review = status?.review.length === 0 ? [{ focus: "room-review", label: "复核任务" }] : [];
    const assignments = item.phase === "review" ? (status?.openAssignments ?? []).map(record =>
      ({ focus: `room-assignment-${record.id}`, label: `完成分工 · ${record.text}` })) : [];
    const actions = [...stops, ...review, ...assignments];
    return actions.length ? [{ room: item, actions }] : [];
  });
  const unknownLegacyMembers = room?.phase === "active" && !room.workflow
    ? state.sessions.filter(item => room.snapshot.includes(item.id) && item.state === "unknown").map(item => item.title)
    : [];
  const relevant = useMemo(() => events.filter(event => event.scope === selected), [events, selected]);
  const timeline = useMemo(() => room ? roomTimeline(relevant, room) : relevant, [room, relevant]);
  const hasConclusion = timeline.some(event => !!event.conclusion);
  function showConclusion() {
    setRoomTab("activity");
    requestAnimationFrame(() => {
      const result = document.getElementById("room-conclusion");
      result?.focus({ preventScroll: true });
      result?.scrollIntoView({ block: "start" });
    });
  }
  async function perform(work: () => Promise<void>) {
    setPending(true);
    setError("");
    try { await work(); await refresh(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : "操作失败。"); }
    finally { setPending(false); }
  }
  function pick(id: string, target: "sessions" | "rooms", fromRoom?: string) {
    setReturnRoom(fromRoom);
    setRoomTab(state.rooms.find(item => item.id === id)?.phase === "draft" ? "details" : "activity");
    setSelected(id); setView(target); setError(""); setTranscript(undefined); setFocusTarget(undefined);
  }
  function openDialog(kind: "session" | "room", trigger: HTMLElement, source?: Room) {
    dialogTrigger.current = trigger;
    setError("");
    setCloneSource(source);
    setDialog(kind);
  }
  function closeDialog() {
    setError("");
    setDialog(undefined);
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = Object.fromEntries(new FormData(event.currentTarget));
    void perform(async () => {
      const cloned = cloneSource && await api<{ room: Room; failedMembers: string[] }>(
        `/rooms/${cloneSource.id}/clone`, { title: data.title },
      );
      const created = cloned ? cloned.room : await api<{ id: string }>(dialog === "room" ? "/rooms" : "/sessions", data);
      pick(created.id, dialog === "room" ? "rooms" : "sessions");
      if (dialog === "room") setRoomTab("details");
      closeDialog();
      if (cloned?.failedMembers.length) {
        setError(`这些成员未能创建新会话：${cloned.failedMembers.join("、")}。可在成员面板重新添加。`);
      }
    });
  }
  const href = session ? `/sessions/${encodeURIComponent(session.id)}` : "";
  function send(event: FormEvent) {
    event.preventDefault();
    const text = input.trim();
    if (!text) return;
    void perform(async () => {
      await api(session ? href + "/input" : `/rooms/${room?.id}/start`, session ? { text } : { text, mode: taskMode });
      setDrafts(current => {
        if (current[selected]?.trim() !== text) return current;
        const next = { ...current };
        delete next[selected];
        return next;
      });
      if (room) setRoomTab("activity");
    });
  }
  const active = view === "sessions" ? session : view === "rooms" ? room : undefined;

  return <div className="workbench">
    <aside className="sidebar">
      <div className="brand"><span><Box size={20} strokeWidth={2.2} /></span><div>Agent Workshop<small>本地工作台</small></div></div>
      <nav aria-label="工作台">
        <button className={view === "sessions" ? "current" : ""} onClick={() => setView("sessions")}><Terminal size={17} /> 会话 <span>{state.sessions.length}</span></button>
        <button className={view === "rooms" ? "current" : ""} onClick={() => setView("rooms")}><Layers size={17} /> 协作室 <span>{state.rooms.length}</span></button>
        <button className={view === "todos" ? "current" : ""} onClick={() => setView("todos")}><ListChecks size={17} /> 待处理 <span>{todoGroups.reduce((sum, group) => sum + group.actions.length, 0)}</span></button>
        <button className={view === "harnesses" ? "current" : ""} onClick={() => setView("harnesses")}><Cpu size={17} /> 本机 Agent</button>
      </nav>
      <div className="sidebar-list">
        <div className="section-label">{view === "rooms" ? "协作室" : "会话"}
          <button title={view === "rooms" ? "新建协作室" : "新建会话"} aria-label={view === "rooms" ? "新建协作室" : "新建会话"} onClick={event => openDialog(view === "rooms" ? "room" : "session", event.currentTarget)}><Plus size={16} /></button>
        </div>
        {view !== "rooms" && <input type="search" aria-label="筛选会话" placeholder="按名称、目录或 Agent 筛选" value={sessionFilter} onChange={event => setSessionFilter(event.target.value)}/>}
        {view === "rooms" ? Array.from(roomGroups, ([cwd, items]) => <section className="room-group" key={cwd ?? ""} aria-label={cwd ?? "未设置工作目录"}>
          <h2 className="section-label" title={cwd}><Folder size={14}/><span>{cwd ?? "未设置工作目录"}</span></h2>
          {items.map(item => <button className={selected === item.id ? "selected" : ""} key={item.id} onClick={() => pick(item.id, "rooms")}><Layers size={15} /><span>{item.title}</span></button>)}
        </section>) :
          visibleSessions.map(item => <button className={selected === item.id ? "selected" : ""} key={item.id} onClick={() => pick(item.id, "sessions")}
            aria-label={item.title} aria-describedby={`session-meta-${item.id}`} title={item.cwd}><Terminal size={15} /><span className="session-list-label"><strong>{item.title}</strong>
            <small id={`session-meta-${item.id}`}>{state.harnesses.find(harness => harness.id === item.harness)?.name ?? item.harness} · {turnLabels[item.state]} · {item.owned ? "受管" : "原生导入"}</small></span></button>)}
        {view !== "rooms" && !!sessionFilter && !visibleSessions.length && <p className="sidebar-empty">没有匹配的会话。</p>}
      </div>
      <div className="connection"><span className={online ? "connected" : ""} />{online ? "本地服务已连接" : "正在连接本地服务"}</div>
    </aside>
    <main>
      <header><div><div className="breadcrumb">工作台 <span>/</span> {navLabels[view]}</div><h1>{active?.title ?? (view === "sessions" ? "会话中心" : navLabels[view])}</h1>
        {(view === "sessions" && session?.cwd || view === "rooms" && room?.cwd) &&
          <div className="path"><Folder size={14}/><span>{view === "rooms" ? room?.cwd : session?.cwd}</span></div>}
        {view === "sessions" && session && returnRoom && <button className="return-room" onClick={() => pick(returnRoom, "rooms")}><ArrowLeft size={14}/> 返回协作室</button>}</div>
        {view !== "todos" && <button className="primary" onClick={event => openDialog(view === "rooms" ? "room" : "session", event.currentTarget)}><Plus size={17}/>{view === "rooms" ? "新建协作室" : "新建会话"}</button>}</header>
      {error && !dialog && <div role="alert" className="error">{error}</div>}
      {view === "todos" ? <section className="todos" aria-label="跨协作室待处理事项">
        {todoGroups.length ? todoGroups.map(group => <article key={group.room.id}><h2>{group.room.title}</h2><ul>
          {group.actions.map(item => <li key={item.focus}><button onClick={() => {
            pick(group.room.id, "rooms"); setRoomTab("details"); setFocusTarget(item.focus);
          }}>{item.label}</button></li>)}
        </ul></article>) : <div className="empty"><ListChecks size={28}/><h2>暂无待处理事项</h2></div>}
      </section> : view === "harnesses" ? <section className="harnesses" aria-label="本机 Agent">
        {state.harnesses.map(harness => <article key={harness.id}><Cpu size={21}/><div><h2>{harness.name}</h2><p>{harness.version ?? (harness.status === "mock" ? "测试适配器" : "版本未知")}</p></div><span className="pill">{harnessLabels[harness.status]}</span>
          <p className="capabilities">{harness.capabilities.map(capability => capabilityLabels[capability]).join(" · ") || harness.reason}</p>
          {["available", "registered"].includes(harness.status) && <button disabled={pending} onClick={() => void perform(async () => { await api(`/harnesses/${harness.id}/discover`, {}); })}>查找会话</button>}</article>)}
        <button disabled={pending} onClick={() => void perform(async () => { await api("/harnesses/scan", {}); })}><RefreshCw size={15}/> 扫描本机 Agent</button>
      </section> : active ? <>
        <div className="summary"><Activity size={16}/><strong>活动</strong><span className="pill">{session && view === "sessions" ? turnLabels[session.state] : room && (room.phase === "active" && (room.workflow?.blocked || unknownLegacyMembers.length) ? "协作暂停" : roomLabels[room.phase])}</span>
          {view === "sessions" && session?.owned && (session.state === "running" ? <button disabled={pending} onClick={() => void perform(async () => { await api(href + "/interrupt", {}); })}><Square size={13}/> 中断</button> :
            <button disabled={pending} onClick={() => void perform(async () => { await api(href + "/resume", {}); })}><RefreshCw size={13}/> 恢复</button>)}
          {view === "sessions" && session && !session.owned && <span className="muted">已发现 · 只读</span>}
          {view === "sessions" && session && state.harnesses.find(h => h.id === session.harness)?.capabilities.includes("history") &&
            <button disabled={pending} onClick={() => {
              if (transcript?.id === session.id) setTranscript(undefined);
              else void perform(async () => setTranscript({ id: session.id, entries: await api<TranscriptEntry[]>(href + "/history") }));
            }}>{transcript?.id === session.id ? "工作台活动" : "原生记录"}</button>}
          {view === "sessions" && session && sessionAvatar && <AvatarPicker key={session.id} avatar={sessionAvatar}
            selected={avatarPreferences[session.id] === sessionAvatar ? sessionAvatar : undefined} reserved={reservedAvatars}
            onChange={value => changeAvatar(session.id, value)}/>}
        </div>
        {view === "rooms" && room && <div className="room-overview">
          <div><strong>当前任务</strong><span>{room.task ?? "等待提交任务"}</span></div>
          <div><strong>下一步</strong>{room.phase === "complete" && hasConclusion
            ? <button className="inline-link" onClick={showConclusion}>查看统一结论</button>
            : room.phase === "active" && (room.workflow?.blocked || unknownLegacyMembers.length > 0)
            ? <button className="inline-link" onClick={() => {
              setRoomTab("details"); setFocusTarget("room-recover");
            }}>前往成员区恢复</button>
            : <span>{room.phase === "draft" ? readiness?.start[0] ?? "提交协作任务"
            : room.phase === "complete" ? "已完成，正在同步时间线"
            : room.phase === "stopping" ? "在成员区确认停止结果"
            : room.phase === "review" ? readiness?.openAssignments.length ? "完成剩余分工" : "验证产物"
            : readiness?.review.length === 0 ? "在成员区发起复核"
            : "等待成员提交结果"}</span>}</div>
        </div>}
        {view === "rooms" && unknownLegacyMembers.length > 0 &&
          <div className="room-checkpoint" role="alert">
            <strong>旧任务待恢复</strong><span>{unknownLegacyMembers.join("、")} 的状态未知。恢复时会保留已完成的成员输出。</span>
          </div>}
        {view === "rooms" && room?.workflow && room.phase === "active" &&
          <div className="room-checkpoint" role={room.workflow.blocked ? "alert" : "status"}>
            <strong>{checkpointLabels[room.workflow.stage]}</strong>
            <span>{room.workflow.blocked ?? (room.workflow.revised ? "一轮修订已安排" : "等待本轮成员完成")}</span>
          </div>}
        {view === "sessions" && state.sessions.length > 1 && <div className="comparison-control">
          <label htmlFor="comparison">对照会话</label>
          <select id="comparison" value={compared?.id ?? ""} onChange={event => setComparison(event.target.value)}>
            <option value="">仅显示当前会话</option>
            {state.sessions.filter(item => item.id !== selected).map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </div>}
        {view === "rooms" && <div className="room-tabs" role="group" aria-label="协作室面板">
          <button aria-pressed={roomTab === "activity"} onClick={() => setRoomTab("activity")}>时间线</button>
          <button aria-pressed={roomTab === "details"} onClick={() => setRoomTab("details")}>成员与看板</button>
        </div>}
        <div className={view === "rooms" ? `activity-area with-room show-${roomTab}` : compared ? "activity-area split" : "activity-area"}>
          <TimelineScroll key={`${selected}:${transcript?.id === selected ? "native" : "activity"}`}
            latest={`${timeline.at(-1)?.seq ?? 0}:${timeline.findLast(event => !!event.conclusion)?.seq ?? 0}`} layout={view === "rooms" ? roomTab : undefined}>
            {view === "sessions" && transcript?.id === selected ? transcript.entries.length ?
              <ol className="timeline">{transcript.entries.map((entry, index) => <li className="transcript-entry" key={index}>
                <Avatar name={entry.role === "user" ? "user" : sessionAvatar || "robot"}/>
                <div>
                  <div className="event-speaker">
                    <small>{entry.role === "user" ? "用户" : session?.title ?? "Agent"}</small>
                    {entry.role === "assistant" && session && session.id === sessionLead && <span className="lead-label">主 Agent</span>}
                  </div>
                  <MessageMarkdown text={entry.text}/>
                </div>
              </li>)}</ol> :
              <div className="empty">暂无原生会话消息。</div> : <Timeline events={timeline} sessions={state.sessions} avatars={agentAvatars}
                lead={view === "rooms" ? room?.workflow?.lead : sessionLead}
                open={view === "rooms" && room ? id => pick(id, "sessions", room.id) : undefined}/>}
          </TimelineScroll>
          {view === "sessions" && compared && <section className="scroll comparison" aria-label="对照会话">
            <div className="comparison-heading"><Avatar name={agentAvatars.get(compared.id) ?? "robot"}/><strong>{compared.title}</strong><span className="pill">{turnLabels[compared.state]}</span></div>
            <Timeline events={events.filter(event => event.scope === compared.id)} sessions={state.sessions} avatars={agentAvatars}/>
          </section>}
          {view === "rooms" && room && <RoomPanel key={room.id} room={room} readiness={readiness} cwd={state.cwd} sessions={state.sessions} available={available} assignedSessions={assignedSessions} pending={pending} perform={perform} refreshKey={timeline.at(-1)?.seq ?? 0} open={id => pick(id, "sessions", room.id)} clone={trigger => openDialog("room", trigger, room)} focusTarget={focusTarget} taskMode={taskMode} avatars={agentAvatars}/>}
        </div>
        {(view === "rooms" ? room?.phase === "draft" : session?.owned) && <form className="composer" onSubmit={send}>
          {view === "rooms" && <label className="task-mode">协作方式
            <select value={taskMode} onChange={event => setTaskMode(event.target.value as RoomTaskMode)}>
              <option value="analysis">分析与汇总</option>
              <option value="code">代码任务与产物验证</option>
              <option value="manual">自由协作</option>
            </select>
          </label>}
          <label htmlFor="message">{view === "rooms" ? "协作任务" : "消息"}</label>
          <textarea id="message" rows={2} value={input} onChange={event => {
            const value = event.target.value;
            setDrafts(current => ({ ...current, [selected]: value }));
          }} placeholder={view === "rooms" ? "描述你希望成员共同完成的任务…" : "输入要发给此会话的消息…"} />
          <button className="primary" aria-describedby={view === "rooms" && readiness?.start.length ? "start-blockers" : undefined}
            disabled={pending || !input.trim() || session?.state === "running" || session?.state === "unknown" || view === "rooms" && !!readiness?.start.length}
            type="submit"><ArrowUp size={16}/>{view === "rooms" ? "开始任务" : "发送"}</button>
          {view === "rooms" && !!readiness?.start.length && <ul id="start-blockers" className="blockers">{readiness.start.map(item => <li key={item}>{item}</li>)}</ul>}
        </form>}
      </> : <section className="empty home"><div className="empty-mark">{view === "rooms" ? <Layers size={28}/> : <Terminal size={28}/>}</div><h2>{view === "rooms" ? "打开协作室" : "打开会话"}</h2><p>{view === "rooms" ? "新建协作室，或从侧栏选择已有协作室。" : "新建会话，或从侧栏选择已有会话。"}</p><button onClick={() => setView("harnesses")}><Cpu size={16}/> 查看本机 Agent</button></section>}
    </main>
    {dialog && <dialog ref={modal} className="workspace-dialog" aria-labelledby="dialog-title" onCancel={event => {
      event.preventDefault(); if (!pending) closeDialog();
    }} onClick={event => { if (!pending && event.target === event.currentTarget) closeDialog(); }} onKeyDown={event => {
      if (event.key !== "Tab") return;
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("input:not([type=hidden]), select, button"))
        .filter(element => !element.matches(":disabled") && element.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }}><form className="dialog" onSubmit={create}>
      <h2 id="dialog-title">{cloneSource ? "复制协作室" : dialog === "room" ? "新建协作室" : "新建会话"}</h2>
      <label>名称<input name="title" required maxLength={120} defaultValue={cloneSource ? `${cloneSource.title.slice(0, 117)} 副本` : undefined} placeholder={dialog === "room" ? "实现复核" : "查看项目目录"}/></label>
      {dialog === "session" && <><label>Agent<select name="harness" required>{available.map(harness => <option key={harness.id} value={harness.id}>{harness.name}{harness.status === "mock" ? "（测试适配器）" : ""}</option>)}</select></label>
        </>}
      {cloneSource ? <div>
        <p>使用「{cloneSource.title}」的成员设置创建独立会话。</p>
        <div className="path"><Folder size={14}/><span>{cloneSource.cwd}</span></div>
      </div> : <DirectoryField initial={(dialog === "room" && room?.cwd) || state.cwd} error={error.includes("目录") ? error : undefined}/>}
      {error && (cloneSource || !error.includes("目录")) && <p role="alert" className="error">{error}</p>}
      <footer><button type="button" disabled={pending} onClick={closeDialog}>取消</button><button className="primary" disabled={pending}>{cloneSource ? (pending ? "正在复制…" : "创建副本") : dialog === "room" ? "创建协作室" : "创建会话"}</button></footer>
    </form></dialog>}
  </div>;
}

createRoot(document.getElementById("root")!).render(<App />);
