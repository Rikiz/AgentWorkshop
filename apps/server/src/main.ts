import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createServer } from "./http.ts";

const directory = process.env.WORKSHOP_DATA ?? join(homedir(), ".agent-workshop");
await mkdir(directory, { recursive: true, mode: 0o700 });
const { server } = await createServer(join(directory, "workshop.sqlite"), process.cwd());
const address = await server.listen({ host: "127.0.0.1", port: Number(process.env.WORKSHOP_PORT ?? 4789) });
console.log(`Agent Workshop available at ${address}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    for (const socket of server.websocketServer.clients) socket.terminate();
    void server.close();
  });
}
