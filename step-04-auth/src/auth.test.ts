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
  "io.modelcontextprotocol/clientInfo": { name: "step-04-vitest", version: "1.0.0" },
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
    // Carol is only in org-b; a token naming org-a must not work for her.
    const response = await rpc("tools/list", {}, { userId: users.carol.id, orgId: "org-a" });
    expect(response.status).toBe(403);
  });
});

describe("tenant isolation", () => {
  it("keeps notes private per user, even inside the same company", async () => {
    const created = await callTool("create_note", { title: "Alice private", content: "only Alice" }, alice);
    const id = created.structuredContent.id as string;

    const bobsList = await callTool("list_notes", { limit: 50 }, bob);
    expect(bobsList.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(id);

    const bobsGet = await callTool("get_note", { id }, bob);
    expect(bobsGet.isError).toBe(true);

    const bobsDelete = await callTool("delete_note", { id }, bob);
    expect(bobsDelete.isError).toBe(true);

    // Still there for Alice.
    expect((await callTool("get_note", { id }, alice)).isError).not.toBe(true);
    await callTool("delete_note", { id }, alice);
  }, 15_000);

  it("keeps notes private across companies", async () => {
    const created = await callTool("create_note", { title: "Carol B", content: "org b" }, carol);
    const id = created.structuredContent.id as string;

    expect((await callTool("get_note", { id }, alice)).isError).toBe(true);
    const list = await callTool("list_notes", { limit: 50 }, alice);
    expect(list.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(id);
    await callTool("delete_note", { id }, carol);
  }, 15_000);

  it("stores notes under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const created = await callTool("create_note", { title: "Key shape", content: "x" }, alice);
    const id = created.structuredContent.id as string;
    expect(await env.NOTES.get(`org:org-a:user:${users.alice.id}:note:${id}`)).not.toBeNull();
    await callTool("delete_note", { id }, alice);
  }, 15_000);

  it("does not let a tool argument choose another company or user", async () => {
    const response = await rpc("tools/list", {}, alice);
    const tools = ((await response.json()) as { result: { tools: Array<{ name: string; inputSchema: any }> } })
      .result.tools;
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props.filter((p) => /org|company|user|tenant/i.test(p)), tool.name).toEqual([]);
    }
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

