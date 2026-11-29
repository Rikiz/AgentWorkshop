import type { Room, WorkshopEvent } from "../../../packages/contracts/src/index.ts";

export function roomTimeline(events: WorkshopEvent[], room: Room) {
  const visible = events.filter(event => event.kind !== "text");
  let final = visible.findLastIndex(event => event.conclusion?.state === "final");
  let draft = visible.findLastIndex(event => event.conclusion?.state === "draft");

  // Older rooms persisted the report in the room and only recorded a status in the timeline.
  if (room.result && final < 0) {
    final = visible.findLastIndex(event => event.kind === "task" && !event.source && (
      event.text === "已完成交叉复核并生成统一结论。" || /^已验证 .*（SHA-256 [0-9a-f]{64}）。/s.test(event.text ?? "")
    ));
  }
  if (room.workflow?.draft && draft < 0) {
    draft = visible.findLastIndex(event => event.kind === "task" && !event.source
      && event.text === "已生成统一结论，等待产物验证或剩余分工确认。");
  }
  return visible.map((event, index) => {
    if (index === final) {
      return { ...event, kind: "conclusion" as const, text: event.text?.split("\n", 1)[0],
        conclusion: event.conclusion ?? { state: "final" as const, text: room.result! } };
    }
    if (index === draft && final < 0) {
      return { ...event, kind: "conclusion" as const,
        conclusion: event.conclusion ?? { state: "draft" as const, text: room.workflow!.draft! } };
    }
    return event.conclusion ? { ...event, conclusion: undefined } : event;
  });
}
