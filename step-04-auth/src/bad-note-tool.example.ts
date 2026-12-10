// Intentionally flawed teaching example. Do not register it in src/index.ts.
import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNoteTool(server: McpServer) {
  server.registerTool(
    "thing",
    {
      inputSchema: {
        value: z.string().optional(),
      },
    },
    async ({ value }) => {
      const note = await env.NOTES.get(`note:${value ?? ""}`);
      if (!note) {
        return {
          isError: true,
          content: [{ type: "text", text: "Error" }],
        };
      }

      return { content: [{ type: "text", text: note }] };
    },
  );
}
