import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "../apps/server/src/http.ts";

const run = promisify(execFile);
const writeEnabled = process.env.WORKSHOP_TEST_WRITE === "1";
const root = await mkdtemp(join(tmpdir(), "workshop-real-room-"));
const { server, store, sessions, rooms } = await createServer(join(root, "workshop.sqlite"), root);
try {
  const url = await server.listen({ host: "127.0.0.1", port: 0 });
  let repository: string | undefined;
  if (writeEnabled) {
    repository = join(root, "repository");
    await mkdir(repository);
    await run("git", ["init", repository]);
    await writeFile(join(repository, "numbers.txt"), "3\n5\n8\n");
    await run("git", ["-C", repository, "add", "numbers.txt"]);
    await run("git", ["-C", repository, "-c", "user.name=Workshop", "-c", "user.email=workshop@example.invalid",
      "-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture"]);
  }
  const cwd = repository ?? root;
  if (!repository) await writeFile(join(cwd, "numbers.txt"), "3\n5\n8\n");
  const room = await rooms.create("Two-engine checksum review", cwd);
  const codex = await rooms.provision(room.id, "codex", "Codex reviewer", url, writeEnabled);
  const open = await rooms.provision(room.id, "opencode-v2", "OpenCode reviewer", url);
  assert.equal(codex.roomTools, true, "Codex room tools");
  assert.equal(open.roomTools, true, "OpenCode room tools");
  if (writeEnabled) assert.notEqual(codex.cwd, open.cwd);
  else assert.equal(codex.cwd, open.cwd);
  console.log("real room workspace and MCP provisioning PASS");
  rooms.start(room.id, [
    "Independently compute the sum of 3, 5, and 8. Use the Workshop roster MCP tool to find the other member's exact ID.",
    "Use the Workshop send MCP tool to share your result with that member. Use the delivery mode wake.",
    "The exact message is CHECKSUM=16，校验成功 ✅. Send it only once. Then reply CHECKSUM=16.",
    "If invoked again by a peer message, use the Workshop inbox tool and reply VERIFIED=16. Do not send additional messages then.",
    writeEnabled
      ? "Only Codex reviewer: before sending the message, create checksum.mjs in your own worktree. Export a pure function named checksum(values) that returns the sum using values.reduce. OpenCode reviewer must not edit files. Do not execute programs."
      : "Do not edit files or invoke the shell.",
  ].join(" "), "manual");
  const until = Date.now() + 270_000;
  let quiescentSince = 0;
  while (Date.now() < until) {
    const messages = rooms.inbox(room.id);
    const checks = messages.filter(message => message.from !== "user");
    const states = [sessions.get(codex.id).state, sessions.get(open.id).state];
    if (states.includes("failed") || states.includes("unknown")) break;
    if (states.every(state => state === "completed") && messages.every(message => message.status === "accepted")) {
      quiescentSince ||= Date.now();
      if (checks.length === 2 || Date.now() - quiescentSince > 4_000) break;
    } else quiescentSince = 0;
    await delay(500);
  }
  const messages = rooms.inbox(room.id).filter(message => message.from !== "user");
  const summary = [codex, open].map(session => ({
    harness: session.harness,
    state: sessions.get(session.id).state,
    visibleToolEvents: store.events(0, session.id).filter(event => event.kind === "tool").length,
    hasChecksum: store.events(0, session.id).some(event => event.mode === "final" && event.text?.includes("CHECKSUM=16")),
    hasVerification: store.events(0, session.id).some(event => event.mode === "final" && event.text?.includes("VERIFIED=16")),
  }));
  console.log("real room observed", summary, messages.map(message => ({ status: message.status, delivery: message.delivery })));
  assert.equal(messages.length, 2, "two peer messages");
  assert.deepEqual(new Set(messages.map(message => message.from)), new Set([codex.id, open.id]));
  assert.ok(messages.every(message => message.status === "accepted" && message.text === "CHECKSUM=16，校验成功 ✅"));
  assert.ok(summary.every(item => item.state === "completed" && item.hasChecksum && item.hasVerification));
  rooms.review(room.id);
  const artifact = writeEnabled ? "checksum.mjs" : "numbers.txt";
  if (writeEnabled && repository) {
    await run(process.execPath, ["--check", join(codex.cwd, artifact)]);
    await assert.rejects(readFile(join(open.cwd, artifact)));
    await assert.rejects(readFile(join(repository, artifact)));
    console.log("Codex generated syntactically valid code only in its Git worktree PASS");
  }
  const result = await rooms.finalize(room.id, "Both agents independently computed and verified the checksum 16.", {
    member: codex.id, path: artifact, expected: writeEnabled ? "values.reduce(" : "3\n5\n8\n",
  });
  assert.equal(result.phase, "complete");
  console.log("real bidirectional MCP, queued wake and verified result PASS");
} finally {
  await server.close();
}
