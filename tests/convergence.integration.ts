import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "../apps/server/src/http.ts";

const root = await mkdtemp(join(tmpdir(), "workshop-real-convergence-"));
const { server, rooms, store } = await createServer(join(root, "workshop.sqlite"), root);
try {
  const url = await server.listen({ host: "127.0.0.1", port: 0 });
  await writeFile(join(root, "measurements.txt"), "3\n5\n8\n", "utf8");
  const room = await rooms.create("跨 Agent 汇总验收", root);
  const codex = await rooms.provision(room.id, "codex", "Codex 核算", url);
  const open = await rooms.provision(room.id, "opencode-v2", "OpenCode 核算", url);
  rooms.start(room.id, "请用只读工具检查 measurements.txt，独立计算数值之和。复核另一位成员的证据后，用中文 Markdown 报告数值、总和及可复核的依据。不要改文件或启动 shell。");
  const deadline = Date.now() + 270_000;
  while (Date.now() < deadline) {
    const current = rooms.get(room.id);
    if (current.phase === "complete" || current.workflow?.blocked) break;
    await delay(500);
  }
  const current = rooms.get(room.id);
  console.log("stage", current.workflow?.stage, "phase", current.phase, "blocked", current.workflow?.blocked ?? false);
  const jobs = rooms.inbox(room.id).filter(message => message.checkpoint);
  for (const job of jobs) {
    const outcome = store.deliveryResult(job.to, job.id);
    console.log(job.checkpoint, job.to.split(":")[0], job.status, outcome.end?.state);
  }
  assert.equal(current.phase, "complete");
  assert.ok(current.result?.includes("16"));
  for (const session of [codex, open]) {
    const review = jobs.find(job => job.to === session.id && job.checkpoint === "peer-review");
    assert.ok(review);
    const input = store.events(0, session.id).find(event => event.kind === "input" && event.deliveryId === review.id);
    assert.ok(input?.text?.includes(session.id === codex.id ? open.title : codex.title));
    assert.match(store.deliveryResult(session.id, review.id).text ?? "", /WORKSHOP_REVIEW\s*:\s*ACCEPT/);
  }
  assert.equal(jobs.filter(job => job.checkpoint === "summary").length, 1);
  assert.equal(store.events(0, room.id).filter(event => event.text === "已完成交叉复核并生成统一结论。").length, 1);
  console.log("真实 Codex 与 OpenCode 双向交叉复核并自动汇总通过。");
} finally { await server.close(); }
