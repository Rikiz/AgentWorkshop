import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Harness } from "../../../../packages/contracts/src/index.ts";

const run = promisify(execFile);
export type Probe = { harness: Harness; path?: string };
const probes = [
  { id: "codex", name: "Codex CLI", program: "codex", env: "WORKSHOP_CODEX", accepted: "0.171.0-alpha.13.2",
    fallback: ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"] },
  { id: "opencode-v2", name: "OpenCode v2", program: "opencode", env: "WORKSHOP_OPENCODE_V2", major: "2.", accepted: "2.3.2",
    fallback: [join(homedir(), ".opencode/bin/opencode")] },
  { id: "opencode-v1", name: "OpenCode v1", program: "opencode", env: "WORKSHOP_OPENCODE_V1", major: "1.", fallback: [] },
  { id: "deepseek", name: "DeepSeek Harness", program: "dsh", env: "WORKSHOP_DEEPSEEK", fallback: [join(homedir(), ".local/bin/dsh")] },
  { id: "claude", name: "Claude Code", program: "claude", env: "WORKSHOP_CLAUDE", fallback: [join(homedir(), ".local/bin/claude")] },
];

export function discoverHarnesses(): Promise<Probe[]> {
  const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const versions = new Map<string, Promise<string | undefined>>();
  function versionAt(file: string) {
    const known = versions.get(file);
    if (known) return known;
    const version = access(file, constants.X_OK)
      .then(() => run(file, ["--version"], { timeout: 2500, maxBuffer: 4096, shell: false }))
      .then(({ stdout }) => stdout.match(/\bv?(\d+\.\d+\.\d+(?:-[\da-z.-]+)?)\b/i)?.[1])
      .catch(() => undefined);
    versions.set(file, version);
    return version;
  }
  return Promise.all(probes.map(async probe => {
    const { id, name } = probe;
    const override = process.env[probe.env];
    const candidates = override && isAbsolute(override) ? [override] : [...paths.map(dir => join(dir, probe.program)), ...probe.fallback];
    for (const path of new Set(candidates)) {
      const version = await versionAt(path);
      if (!version || (probe.major && !version.startsWith(probe.major))) continue;
      const available = version === probe.accepted;
      const capabilities: Harness["capabilities"] = available
        ? ["list", "create", "resume", "stream", "interrupt", "steer", "roomTools", "history", ...(id === "codex" ? ["workspaceWrite" as const] : [])]
        : [];
      return { harness: { id, name, version, status: available ? "available" : "unsupported", capabilities }, path };
    }
    return { harness: { id, name, status: "missing", capabilities: [] } };
  }));
}
