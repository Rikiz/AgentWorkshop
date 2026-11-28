import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { WorkshopError } from "./adapter.ts";

export async function workspacePath(input: string) {
  if (!isAbsolute(input)) throw new WorkshopError(400, "请输入工作目录的绝对路径。");
  const directory = await realpath(input).catch(() => undefined);
  if (!directory || !(await stat(directory).catch(() => undefined))?.isDirectory()) {
    throw new WorkshopError(400, "工作目录不存在、无法访问或不是文件夹。");
  }
  return directory;
}

export async function browseWorkspace(input?: string) {
  const cwd = await workspacePath(input || homedir());
  const entries = await readdir(cwd, { withFileTypes: true }).catch(() => {
    throw new WorkshopError(403, "无法读取此工作目录。");
  });
  const directories = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name)).map(entry => ({ name: entry.name, path: join(cwd, entry.name) }));
  const parent = dirname(cwd);
  return { cwd, parent: parent === cwd ? undefined : parent, directories: directories.slice(0, 500) };
}
