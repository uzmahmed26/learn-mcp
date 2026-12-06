import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Create the handler once at module level.
// The factory builds a fresh McpServer per request — no request state in
// module scope, so concurrent users never share tool state (this is why the
// statelessness test in step 01 exists).
const handler = createMcpHandler(async () => {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  // greet: required name string → friendly greeting
  server.registerTool("greet", {
    description: "Greet a person by name",
    annotations: { readOnlyHint: true },
    inputSchema: {
      name: z.string().min(1).describe("Name to greet"),
    },
  }, async ({ name }) => {
    return {
      content: [{ type: "text", text: `Hello, ${name}!` }],
    };
  });

  // get_time: optional IANA timezone → current time
  server.registerTool("get_time", {
    description: "Get the current time",
    annotations: { readOnlyHint: true },
    inputSchema: {
      timezone: z
        .string()
        .optional()
        .describe("IANA timezone name, e.g. America/New_York"),
    },
  }, async ({ timezone }) => {
    const now = new Date();
    const timeStr = now.toLocaleTimeString("en-US", {
      timeZone: timezone ?? "UTC",
    });
    return {
      content: [{ type: "text", text: `Current time: ${timeStr}` }],
    };
  });

  return server;
});

export default {
  async fetch(request: Request, env: any, ctx: any) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
};