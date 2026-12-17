import { describe, expect, it, vi } from "vitest";

// Stub Better Auth's JWT verification so each token below returns a controlled
// payload. This tests authenticateRequest's own checks (audience, sub, org)
// without needing a real signing key; the real signature path is covered by
// the OAuth end-to-end test in oauth-e2e.test.ts.
const BASE = "https://learn-mcp-step-05.example.test";

vi.mock("./auth", () => ({
  createAuth: () => ({
    api: {
      verifyJWT: async ({ body }: { body: { token: string } }) => {
        const payloads: Record<string, Record<string, unknown>> = {
          "valid-token": { sub: "user-1", org: "org-1", aud: `${BASE}/mcp` },
          "valid-aud-array": { sub: "user-1", org: "org-1", aud: ["https://other.example/mcp", `${BASE}/mcp`] },
          "wrong-audience": { sub: "user-1", org: "org-1", aud: `${BASE}/other` },
          "missing-audience": { sub: "user-1", org: "org-1" },
          "missing-sub": { org: "org-1", aud: `${BASE}/mcp` },
          "missing-org": { sub: "user-1", aud: `${BASE}/mcp` },
          "numeric-sub": { sub: 123, org: "org-1", aud: `${BASE}/mcp` },
          "numeric-org": { sub: "user-1", org: 456, aud: `${BASE}/mcp` },
        };
        if (body.token === "verifier-throws") throw new Error("bad signature");
        const payload = payloads[body.token];
        if (!payload) throw new Error("unknown token");
        return { payload };
      },
    },
    handler: async () => new Response("mock", { status: 501 }),
  }),
}));

import { authenticateRequest } from "./routes";

const env = { BETTER_AUTH_URL: BASE } as unknown as Env;

function requestWith(token?: string) {
  return new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

async function expectInvalidToken(token?: string) {
  const result = await authenticateRequest(requestWith(token), env);
  expect(result).toBeInstanceOf(Response);
  const response = result as Response;
  expect(response.status).toBe(401);
  if (token) {
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  }
}

describe("authenticateRequest claim checks (stubbed JWT verifier)", () => {
  it("accepts a valid token with the MCP audience as a string", async () => {
    await expect(authenticateRequest(requestWith("valid-token"), env))
      .resolves.toEqual({ userId: "user-1", orgId: "org-1" });
  });

  it("accepts a valid token when the MCP audience is one of several aud values", async () => {
    await expect(authenticateRequest(requestWith("valid-aud-array"), env))
      .resolves.toEqual({ userId: "user-1", orgId: "org-1" });
  });

  it("rejects a token verified for a different audience", async () => {
    await expectInvalidToken("wrong-audience");
  });

  it("rejects a token with no audience", async () => {
    await expectInvalidToken("missing-audience");
  });

  it("rejects a token with no sub claim", async () => {
    await expectInvalidToken("missing-sub");
  });

  it("rejects a token with no org claim (no company chosen at connect time)", async () => {
    await expectInvalidToken("missing-org");
  });

  it("rejects a token whose sub claim is not a string", async () => {
    await expectInvalidToken("numeric-sub");
  });

  it("rejects a token whose org claim is not a string", async () => {
    await expectInvalidToken("numeric-org");
  });

  it("rejects a token the verifier throws on (bad signature or issuer)", async () => {
    await expectInvalidToken("verifier-throws");
  });

  it("rejects a request with no bearer token", async () => {
    await expectInvalidToken();
  });
});
