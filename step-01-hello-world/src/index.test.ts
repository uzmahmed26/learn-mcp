import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id?: number | string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
  };
  error?: { code: number; message: string };
};

describe("greet tool", () => {
  it("keeps 20 concurrent tool calls matched to their requested names", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Person ${index + 1}`);

    await Promise.all(
      names.map(async (name, index) => {
        const id = index + 1;
        const response = await exports.default.fetch(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Host: "localhost",
              "MCP-Protocol-Version": "2026-07-28",
              "Mcp-Method": "tools/call",
              "Mcp-Name": "greet",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: {
                name: "greet",
                arguments: { name },
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientInfo": {
                    name: "step-01-vitest",
                    version: "1.0.0",
                  },
                  "io.modelcontextprotocol/clientCapabilities": {},
                },
              },
            }),
          }),
        );

        expect(response.status, await response.clone().text()).toBe(200);

        const message = (await response.json()) as JsonRpcResponse;
        expect(message.jsonrpc).toBe("2.0");
        expect(message.id).toBe(id);
        expect(message.error).toBeUndefined();
        expect(message.result?.content).toContainEqual(
          expect.objectContaining({
            type: "text",
            text: `Hello, ${name}!`,
          }),
        );
      }),
    );
  });
});
