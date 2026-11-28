import { execFile } from "node:child_process";
import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Harness } from "../../../../packages/contracts/src/index.ts";
import type { Adapter } from "../adapter.ts";
import { CodexAdapter } from "./codex.ts";
import { OpenCodeV1Adapter } from "./opencode-v1.ts";
import { OpenCodeV2Adapter } from "./opencode-v2.ts";

const run = promisify(execFile);
export type Probe = { harness: Harness; path?: string; adapter?: Adapter };
const descriptors = [
  { id: "codex", name: "Codex CLI", program: "codex", override: "WORKSHOP_CODEX",
    fallback: ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"] },
  { id: "opencode-v2", name: "OpenCode v2", program: "opencode", override: "WORKSHOP_OPENCODE_V2",
    fallback: [join(homedir(), ".opencode/bin/opencode")] },
  { id: "opencode-v1", name: "OpenCode v1", program: "opencode", override: "WORKSHOP_OPENCODE_V1", fallback: [join(homedir(), ".opencode/bin/opencode")] },
  { id: "deepseek", name: "DeepSeek Harness", program: "dsh", override: "WORKSHOP_DEEPSEEK", fallback: [join(homedir(), ".local/bin/dsh")] },
  { id: "claude", name: "Claude Code", program: "claude", override: "WORKSHOP_CLAUDE", fallback: [join(homedir(), ".local/bin/claude")] },
] as const;
const pathsByAdapter = new WeakMap<Adapter, string>();
const transports = { codex: CodexAdapter, "opencode-v2": OpenCodeV2Adapter, "opencode-v1": OpenCodeV1Adapter };

export async function discoverHarnesses(cwd = process.cwd(), active = new Map<string, Adapter>()): Promise<Probe[]> {
  const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const binaries = new Map<string, Promise<{ path: string; version?: string } | undefined>>();
  function inspect(file: string) {
    if (!binaries.has(file)) binaries.set(file, (async () => {
      try {
        await access(file, constants.X_OK);
        const path = await realpath(file);
        if (!(await stat(path)).isFile()) return;
        const report = await run(path, ["--version"], { timeout: 2500, maxBuffer: 4096, shell: false, windowsHide: true }).catch(() => undefined);
        const version = report && (report.stdout + report.stderr).match(/\bv?(\d+\.\d+\.\d+(?:-[\da-z.-]+)?)\b/i)?.[1];
        return { path, version };
      } catch { return undefined; }
    })());
    return binaries.get(file)!;
  }
  const found: Probe[] = [];
  const successfullyProbed = new Set([...active.values()].flatMap(adapter => pathsByAdapter.get(adapter) ?? []));
  for (const probe of descriptors) {
    const { id, name } = probe;
    const existing = active.get(id);
    if (existing) { found.push({ harness: existing.harness, adapter: existing }); continue; }
    const override = process.env[probe.override];
    const names = process.platform === "win32" ? [probe.program + ".exe"] : [probe.program];
    const candidates = override && isAbsolute(override) ? [override] : [...paths.flatMap(dir => names.map(name => join(dir, name))), ...probe.fallback];
    const installed = (await Promise.all([...new Set(candidates)].map(inspect))).filter(value => value !== undefined);
    const Type = id in transports ? transports[id as keyof typeof transports] : undefined;
    // A version can tell us which OpenCode protocol to try first. The handshake decides availability.
    const preferred = id === "opencode-v1" ? "1." : "2.";
    const ordered = [...installed].sort((a, b) => Number(b.version?.startsWith(preferred) ?? false) - Number(a.version?.startsWith(preferred) ?? false));
    let result: Probe | undefined;
    let failed: typeof installed[number] | undefined;
    for (const candidate of ordered) {
      if (successfullyProbed.has(candidate.path)) continue;
      if (!Type) { failed = candidate; break; }
      const capabilities: Harness["capabilities"] = [
        "list", "create", "resume", "stream", "interrupt", "roomTools", "history",
        ...(id === "opencode-v1" ? [] : ["steer" as const]), ...(id === "codex" ? ["workspaceWrite" as const] : []),
      ];
      const harness: Harness = { id, name, version: candidate.version, status: "available", capabilities };
      const adapter = new Type(harness, candidate.path, cwd);
      try {
        await adapter.probe();
        await adapter.close();
        result = { harness, path: candidate.path, adapter };
        successfullyProbed.add(candidate.path);
        pathsByAdapter.set(adapter, candidate.path);
        break;
      } catch {
        await adapter.close().catch(() => undefined);
        failed = candidate;
      }
    }
    found.push(result ?? { path: failed?.path, harness: {
      id, name, version: failed?.version, status: failed ? "unsupported" : "missing", capabilities: [],
      reason: failed ? Type ? "未能连接本机 Agent 接口。请检查该 CLI 是否能独立启动。" : "已发现本机 CLI。可通过外部适配器协议接入。" : undefined,
    } });
  }
  return found;
}
