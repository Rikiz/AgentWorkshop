import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CodexAdapter } from "../apps/server/src/native/codex.ts";
import { OpenCodeV2Adapter } from "../apps/server/src/native/opencode-v2.ts";
import { discoverHarnesses } from "../apps/server/src/native/discovery.ts";
import { SessionManager } from "../apps/server/src/sessions.ts";
import { Store } from "../apps/server/src/store.ts";

const selection = process.argv.slice(2);
const probes = (await discoverHarnesses()).filter(({ harness }) => selection.length
  ? selection.includes(harness.id)
  : ["codex", "opencode-v2"].includes(harness.id));
let failed = false;
await Promise.all(probes.map(async ({ harness, path }) => {
  if (!path || harness.status !== "available") {
    console.log(harness.id, "SKIP", harness.status);
    failed = true;
    return;
  }
  const cwd = await mkdtemp(join(tmpdir(), "agent-workshop-integration-"));
  const store = new Store(":memory:");
  const Adapter = harness.id === "codex" ? CodexAdapter : OpenCodeV2Adapter;
  const adapter = new Adapter(harness, path, cwd);
  const manager = new SessionManager(store, new Map([[harness.id, adapter]]));
  try {
    await adapter.list();
    console.log(harness.id, "list PASS");
    const session = await manager.create(harness.id, "Agent Workshop integration", cwd);
    console.log(harness.id, "create PASS");
    for (const marker of ["WORKSHOP-ALPHA", "WORKSHOP-BETA"]) {
      const since = store.events(0).at(-1)?.seq ?? 0;
      await manager.send(session.id, `Reply with exactly ${marker}. Do not call tools or modify files.`);
      for (let count = 0; count < 540 && manager.get(session.id).state === "running"; count++) await delay(500);
      const state = manager.get(session.id).state;
      const text = store.events(since, session.id).filter(event => event.kind === "text" && event.mode === "final").map(event => event.text).join("");
      assert.equal(state, "completed", "model turn state");
      assert.ok(text.includes(marker), "final marker");
      assert.ok(store.events(since, session.id).some(event => event.kind === "text" && event.mode === "delta"), "live delta");
      console.log(harness.id, marker, "reply and delta PASS");
      if (marker === "WORKSHOP-ALPHA") {
        await manager.resume(session.id);
        console.log(harness.id, "resume PASS");
      }
    }
    const history = await manager.history(session.id);
    assert.ok(history.some(entry => entry.role === "assistant" && entry.text.includes("WORKSHOP-BETA")));
    console.log(harness.id, "visible native history PASS");
    const turnStart = store.events(0, session.id).at(-1)?.seq ?? 0;
    await manager.send(session.id, "Output a 300-line list of numbers. Do not call tools.", "user");
    if (process.env.WORKSHOP_TEST_STEER === "1") {
      for (let attempt = 0; attempt < 160; attempt++) {
        const started = store.events(turnStart, session.id).some(event => event.kind === "text");
        if (started || manager.get(session.id).state !== "running") break;
        await delay(250);
      }
      await manager.steer(session.id, "When you next choose an action, finish the list at the next suitable stopping point.");
      console.log(harness.id, "active steering RPC accepted PASS");
    }
    await manager.interrupt(session.id);
    for (let count = 0; count < 40 && manager.get(session.id).state === "running"; count++) await delay(250);
    assert.equal(manager.get(session.id).state, "interrupted");
    console.log(harness.id, "interrupt PASS");
  } catch (error) {
    console.log(harness.id, "FAIL", error instanceof Error ? error.message : "Unknown error");
    failed = true;
  } finally {
    await adapter.close();
    store.close();
  }
}));
if (failed) process.exitCode = 1;
