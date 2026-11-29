import { Atom, Bot, CircuitBoard, Compass, Feather, Puzzle, Sparkles, Telescope, UserRound, Workflow } from "lucide-react";
import type { Room, Session } from "../../../packages/contracts/src/index.ts";

const presets = {
  robot: { label: "机器人", icon: Bot },
  compass: { label: "罗盘", icon: Compass },
  telescope: { label: "望远镜", icon: Telescope },
  atom: { label: "原子", icon: Atom },
  circuit: { label: "电路板", icon: CircuitBoard },
  puzzle: { label: "拼图", icon: Puzzle },
  stars: { label: "星光", icon: Sparkles },
  feather: { label: "羽毛", icon: Feather },
};
type AgentAvatar = keyof typeof presets;
export type AvatarPreferences = Record<string, AgentAvatar>;
type AvatarName = AgentAvatar | "user" | "scheduler";
const candidates = Object.keys(presets) as AgentAvatar[];
export const avatarStorageKey = "workshop.agent-avatars";

export function loadAvatarPreferences(): AvatarPreferences {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(avatarStorageKey) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === "string" && Object.hasOwn(presets, value)));
  } catch {
    return {};
  }
}

export function resolveAgentAvatars(sessions: Session[], rooms: Room[], preferences: AvatarPreferences) {
  const assigned = new Map<string, AgentAvatar>();
  for (const room of rooms) {
    const available = new Set(candidates);
    for (const id of room.members) {
      if (available.delete(preferences[id])) assigned.set(id, preferences[id]);
    }
    for (const id of room.members) {
      if (assigned.has(id)) continue;
      const avatar = available.values().next().value;
      if (avatar) {
        available.delete(avatar);
        assigned.set(id, avatar);
      }
    }
  }
  for (const session of sessions) {
    if (assigned.has(session.id)) continue;
    const hash = Array.from(session.id).reduce((value, character) => (31 * value + character.charCodeAt(0)) >>> 0, 0);
    assigned.set(session.id, preferences[session.id] ?? candidates[hash % candidates.length]);
  }
  return assigned;
}

export function Avatar({ name }: { name: AvatarName }) {
  const Icon = name === "user" ? UserRound : name === "scheduler" ? Workflow : presets[name].icon;
  return <span className="speaker-avatar" data-avatar={name} aria-hidden="true"><Icon size={16} /></span>;
}

export function AvatarPicker({ avatar, selected, reserved, onChange }: {
  avatar: AgentAvatar; selected?: AgentAvatar; reserved: Set<AgentAvatar>; onChange: (value?: AgentAvatar) => void;
}) {
  return <details className="avatar-picker">
    <summary><Avatar name={avatar}/> 更换头像</summary>
    <div className="avatar-presets" role="group" aria-label="选择 Agent 头像">
      <button type="button" aria-pressed={!selected} onClick={() => onChange()}>自动分配</button>
      {candidates.map(name => <button type="button" key={name} aria-pressed={selected === name}
        disabled={reserved.has(name)} title={reserved.has(name) ? "同一协作室的其他成员已选用" : undefined}
        onClick={() => onChange(name)}><Avatar name={name}/> {presets[name].label}</button>)}
    </div>
  </details>;
}
