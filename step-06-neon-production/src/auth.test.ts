import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { fetchAs, seedDatabase, users } from "./test-helpers";
import { challenge } from "./routes";

type Who = { userId?: string; orgId?: string; anonymous?: boolean };
type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: any;
};

let nextId = 1000;
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "step-05-vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function rpc(method: string, params: Record<string, unknown>, who: Who, name?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: "localhost",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;
  return fetchAs(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params: { ...params, _meta: meta } }),
    }),
    who,
  );
}

async function callTool(name: string, args: Record<string, unknown>, who: Who): Promise<ToolResult> {
  const response = await rpc("tools/call", { name, arguments: args }, who, name);
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

const alice: Who = { userId: users.alice.id, orgId: "org-a" };
const bob: Who = { userId: users.bob.id, orgId: "org-a" };
const carol: Who = { userId: users.carol.id, orgId: "org-b" };

beforeAll(seedDatabase);

describe("authentication", () => {
  it("answers an unauthenticated /mcp request with 401 and a WWW-Authenticate challenge", async () => {
    const response = await rpc("tools/list", {}, { anonymous: true });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("builds a challenge that points at the protected-resource metadata", () => {
    const response = challenge({ BETTER_AUTH_URL: "https://example.workers.dev" } as unknown as Env);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://example.workers.dev/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("refuses a user who is not a member of the company named in the token", async () => {
    const response = await rpc("tools/list", {}, { userId: users.carol.id, orgId: "org-a" });
    expect(response.status).toBe(403);
  });
});

describe("tool surface and tenant guardrails", () => {
  it("exposes the Step 05/06 sales tools plus list_company_members, with no KV notes tools", async () => {
    const response = await rpc("tools/list", {}, alice);
    const tools = ((await response.json()) as {
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: any }> };
    }).result.tools;

    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
    ]);

    for (const tool of tools) {
      // Everything is read-only except create_order, the one write tool.
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(tool.name !== "create_order");
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props.filter((p) => /org|company|user|tenant|sql|query/i.test(p)), tool.name).toEqual([]);
    }
  });

  it("returns a recoverable tool error when Neon DATABASE_URL is unreachable", async () => {
    const result = await callTool("describe_schema", { includeStaging: false }, alice);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Database query failed:");
  });

  it("returns a recoverable tool error when answer_business_question runs without a live Neon DB", async () => {
    const result = await callTool("answer_business_question", { question: "monthly_revenue", limit: 5 }, carol);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Database query failed:");
  });
});

describe("roles", () => {
  it("lets an admin list company members of their own company only", async () => {
    const result = await callTool("list_company_members", {}, alice);
    expect(result.isError).not.toBe(true);
    const ids = result.structuredContent.members.map((m: { userId: string }) => m.userId).sort();
    expect(ids).toEqual([users.alice.id, users.bob.id].sort());
  });

  it("refuses a plain member with a 403-style error", async () => {
    const result = await callTool("list_company_members", {}, bob);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403 Forbidden");
  });

  it("re-reads the role on every request", async () => {
    expect((await callTool("list_company_members", {}, bob)).isError).toBe(true);
    await env.DB.prepare("UPDATE member SET role = 'admin' WHERE id = 'm2'").run();
    try {
      expect((await callTool("list_company_members", {}, bob)).isError).not.toBe(true);
    } finally {
      await env.DB.prepare("UPDATE member SET role = 'member' WHERE id = 'm2'").run();
    }
    expect((await callTool("list_company_members", {}, bob)).isError).toBe(true);
  });

  it("denies a removed member immediately", async () => {
    await env.DB.prepare("DELETE FROM member WHERE id = 'm2'").run();
    try {
      expect((await rpc("tools/list", {}, bob)).status).toBe(403);
    } finally {
      await env.DB.prepare(
        "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m2','org-a','user-bob','member',?1)",
      ).bind(Date.now()).run();
    }
  });
});
