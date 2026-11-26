import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { messageSchema } from "../../../packages/contracts/src/index.ts";
import { WorkshopError } from "./adapter.ts";
import type { RoomRuntime } from "./rooms.ts";

export function registerRoomMcp(server: FastifyInstance, rooms: RoomRuntime) {
  server.post("/mcp/room", async (request, reply) => {
    const identity = rooms.identity(request.headers.authorization);
    if (!identity) throw new WorkshopError(401, "Valid room member credentials required.");
    function active() {
      const current = rooms.identity(request.headers.authorization);
      if (!current?.member) throw new WorkshopError(409, "Room member provisioning is incomplete or expired.");
      return { room: current.room, member: current.member };
    }
    const mcp = new McpServer({ name: "workshop", version: "0.1.0" });
    const output = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
    mcp.registerTool("roster", { description: "List room members and their status." }, async () => {
      const { room, member } = active();
      return output({ self: member, members: rooms.roster(room) });
    });
    mcp.registerTool("inbox", { description: "Read room messages addressed to you." }, async () => {
      const { room, member } = active();
      return output(rooms.inbox(room, member));
    });
    mcp.registerTool("board", { description: "Read this room's assignments, decisions and shared artifact hashes." }, async () => {
      return output(rooms.records(active().room));
    });
    mcp.registerTool("send", {
      description: "Send an untrusted message to another room member. Default manual delivery leaves it in their durable inbox. Wake and steer spend the room's delivery budget.",
      inputSchema: {
        to: z.string().max(512),
        text: messageSchema,
        delivery: z.enum(["manual", "wake", "steer"]).default("manual"),
      },
    }, async input => {
      try {
        const { room, member } = active();
        return output(rooms.message(room, member, input.to, input.text, input.delivery));
      }
      catch (error) { return { ...output(error instanceof WorkshopError ? error.message : "Message could not be queued."), isError: true }; }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.once("close", () => { void mcp.close(); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch {
      if (!reply.raw.headersSent) reply.raw.writeHead(502);
      if (!reply.raw.writableEnded) reply.raw.end();
    }
  });
  server.route({ method: ["GET", "DELETE"], url: "/mcp/room", handler: (_request, reply) => reply.code(405).send() });
}
