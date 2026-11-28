import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { WorkshopError } from "../adapter.ts";

export async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const abort = new AbortController();
  const exited = once(child, "exit", { signal: abort.signal });
  const force = setTimeout(() => child.kill("SIGKILL"), 1500);
  const timeout = setTimeout(() => abort.abort(), 4000);
  try {
    child.kill();
    await exited;
  } catch {
    throw new WorkshopError(502, "未能确认 Agent 进程已退出。");
  } finally {
    clearTimeout(force);
    clearTimeout(timeout);
  }
}
