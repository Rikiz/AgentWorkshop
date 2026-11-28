import { z } from "zod";

export const capabilities = ["list", "create", "resume", "stream", "interrupt", "steer", "queue", "roomTools", "workspaceWrite", "history"] as const;
export type Capability = (typeof capabilities)[number];
export type Harness = {
  id: string;
  name: string;
  version?: string;
  reason?: string;
  status: "available" | "unsupported" | "missing" | "mock" | "registered";
  capabilities: readonly Capability[];
};
export type TurnState = "idle" | "running" | "completed" | "interrupted" | "failed" | "unknown";
export type NativeSession = { nativeId: string; title: string; cwd: string; roomTools?: boolean };
export type Session = NativeSession & {
  id: string;
  harness: string;
  owned: boolean;
  workspaceWrite?: boolean;
  state: TurnState;
};
export type AdapterEvent =
  | { kind: "text"; text: string; mode?: "delta" | "final" }
  | { kind: "tool"; text: string }
  | { kind: "turn"; state: Exclude<TurnState, "idle" | "running">; text?: string };
export type EventDraft = {
  scope: string;
  kind: "input" | "text" | "tool" | "turn" | "room" | "message" | "task";
  text?: string;
  state?: TurnState;
  source?: string;
  mode?: "delta" | "final";
  key?: string;
};
export type WorkshopEvent = EventDraft & { seq: number; at: string };
export const titleSchema = z.string().trim().min(1).max(120);
export const messageSchema = z.string().trim().min(1).max(24_000);
export type Delivery = "manual" | "wake" | "steer";
export type Room = { id: string; title: string; cwd?: string; phase: "draft" | "active" | "stopping" | "stopped" | "review" | "complete"; task?: string; members: string[]; snapshot: string[]; remaining: number; result?: string };
export type RoomMessage = { id: string; from: string; to: string; text: string; delivery: Delivery; status: "pending" | "sending" | "accepted" | "unknown" | "cancelled"; detail?: string };

export type RoomRecord =
  | { id: string; at: string; kind: "assignment"; text: string; owner?: string; closed: boolean }
  | { id: string; at: string; kind: "decision"; text: string }
  | { id: string; at: string; kind: "artifact"; text: string; member: string; path: string; sha256: string };

export type TranscriptEntry = { role: "user" | "assistant"; text: string };
