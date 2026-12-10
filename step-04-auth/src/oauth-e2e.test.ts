import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0000_auth.sql?raw";
import { createWorker } from "./index";
import { authenticateRequest } from "./routes";

const worker = createWorker(authenticateRequest);
const baseUrl = "https://learn-mcp-step-04.example.test";
const testEnv = {
  ...env,
  BETTER_AUTH_URL: baseUrl,
  BETTER_AUTH_SECRET: "test-secret-for-oauth-e2e-at-least-32-chars",
} as unknown as Env;

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

function callWorker(pathOrUrl: string, init?: RequestInit) {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${baseUrl}${pathOrUrl}`;
  return worker.fetch(new Request(url, init), testEnv, ctx);
}

function mergeCookies(jar: Map<string, string>, headers: Headers) {
  const setCookies = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (headers.get("set-cookie") ? [headers.get("set-cookie")!] : []);
  for (const raw of setCookies) {
    const pair = raw.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
}

async function pkcePair() {
  const verifier = "verifier-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

beforeAll(async () => {
  const statements = authMigrationSql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sql of statements) {
    await env.DB.prepare(sql).run();
  }
});

describe("CORS and discovery", () => {
  it("answers OPTIONS preflight on /mcp and discovery endpoints", async () => {
    const mcpPreflight = await callWorker("/mcp", { method: "OPTIONS" });
    expect(mcpPreflight.status).toBe(204);
    expect(mcpPreflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(mcpPreflight.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");

    const metaPreflight = await callWorker("/.well-known/oauth-protected-resource/mcp", { method: "OPTIONS" });
    expect(metaPreflight.status).toBe(204);
    expect(metaPreflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("does not expose wildcard CORS on cookie-authenticated sign-in routes", async () => {
    const res = await callWorker("/sign-in");
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("serves RFC 9728 protected-resource metadata and RFC 8414 authorization-server metadata", async () => {
    const pr = await callWorker("/.well-known/oauth-protected-resource/mcp");
    expect(pr.status).toBe(200);
    expect(pr.headers.get("access-control-allow-origin")).toBe("*");
    expect(await pr.json()).toEqual({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ["header"],
    });

    const asMeta = await callWorker("/.well-known/oauth-authorization-server");
    expect(asMeta.status).toBe(200);
    const metaJson = (await asMeta.json()) as {
      issuer: string;
      client_id_metadata_document_supported?: boolean;
      registration_endpoint?: string;
    };
    expect(metaJson.issuer).toBe(baseUrl);
    expect(metaJson.client_id_metadata_document_supported).toBe(true);
    expect(metaJson.registration_endpoint).toBe(`${baseUrl}/api/auth/oauth2/register`);
  });

  it("rejects missing or invalid bearer tokens with 401 and WWW-Authenticate", async () => {
    const missing = await callWorker("/mcp", { method: "POST", body: "{}" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain(
      `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(missing.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");

    const bad = await callWorker("/mcp", {
      method: "POST",
      headers: { authorization: "Bearer not-a-jwt" },
      body: "{}",
    });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });
});

describe("Better Auth OAuth 2.1 end-to-end flow", () => {
  it("completes DCR, sign-up, company selection, consent, token exchange, and authenticated /mcp calls", async () => {
    // 1. Register a public PKCE client via DCR (fallback client registration).
    const regRes = await callWorker("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "E2E Test Client",
        redirect_uris: ["https://client.example/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    // 2. Start /authorize -> redirects to /sign-in with signed oauth_query.
    const { verifier, challenge } = await pkcePair();
    const authParams = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "openid profile email",
      state: "xyz-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${baseUrl}/mcp`,
    });
    const authRes = await callWorker(`/api/auth/oauth2/authorize?${authParams.toString()}`, {
      redirect: "manual",
    });
    expect(authRes.status).toBe(302);
    const signInLocation = new URL(authRes.headers.get("location")!, baseUrl);
    expect(signInLocation.pathname).toBe("/sign-in");
    const oauthQuery = signInLocation.search.slice(1);

    // 3. Sign up -> creates user + personal org + session, returns redirect to /select-company.
    const cookies = new Map<string, string>();
    const signUpRes = await callWorker("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({
        name: "Uzma Test",
        email: "uzma-e2e@example.test",
        password: "Password123!",
        oauth_query: oauthQuery,
      }),
    });
    expect(signUpRes.status).toBe(200);
    mergeCookies(cookies, signUpRes.headers);
    const signUpData = (await signUpRes.json()) as { url?: string };
    expect(signUpData.url).toBeDefined();
    const selectCompanyUrl = new URL(signUpData.url!, baseUrl);
    expect(selectCompanyUrl.pathname).toBe("/select-company");

    // 4. List personal company and set it active.
    const orgsRes = await callWorker("/api/auth/organization/list", {
      headers: { cookie: cookieHeader(cookies) },
    });
    expect(orgsRes.status).toBe(200);
    const orgs = (await orgsRes.json()) as Array<{ id: string; name: string }>;
    expect(orgs.length).toBe(1);
    const orgId = orgs[0].id;

    const setActiveRes = await callWorker("/api/auth/organization/set-active", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
        cookie: cookieHeader(cookies),
      },
      body: JSON.stringify({ organizationId: orgId }),
    });
    expect(setActiveRes.status).toBe(200);
    mergeCookies(cookies, setActiveRes.headers);

    // 5. Continue post-login -> redirects to /consent with ba_pl marker.
    const contRes = await callWorker("/api/auth/oauth2/continue", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
        cookie: cookieHeader(cookies),
      },
      body: JSON.stringify({
        postLogin: true,
        oauth_query: selectCompanyUrl.search.slice(1),
      }),
    });
    expect(contRes.status).toBe(200);
    const contData = (await contRes.json()) as { url: string };
    const consentUrl = new URL(contData.url, baseUrl);
    expect(consentUrl.pathname).toBe("/consent");

    // 6. Approve consent -> returns redirect to client callback with authorization code.
    const consentRes = await callWorker("/api/auth/oauth2/consent", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
        cookie: cookieHeader(cookies),
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentUrl.search.slice(1),
      }),
    });
    expect(consentRes.status).toBe(200);
    const consentData = (await consentRes.json()) as { url: string };
    const callbackUrl = new URL(consentData.url);
    expect(callbackUrl.origin + callbackUrl.pathname).toBe("https://client.example/callback");
    const code = callbackUrl.searchParams.get("code");
    expect(code).toBeTruthy();

    // 7. Exchange code for JWT access token.
    const tokenRes = await callWorker("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        client_id: clientId,
        redirect_uri: "https://client.example/callback",
        code_verifier: verifier,
        resource: `${baseUrl}/mcp`,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenData = (await tokenRes.json()) as { access_token: string };
    expect(tokenData.access_token).toBeTruthy();

    // 8. Call /mcp with the real access token (create_note + list_company_members).
    const mcpHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${tokenData.access_token}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "create_note",
    };
    const createRes = await callWorker("/mcp", {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_note",
          arguments: { title: "OAuth E2E Note", content: "Issued via real JWT" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(createRes.status).toBe(200);
    const createJson = (await createRes.json()) as { result: { structuredContent: { id: string } } };
    const noteId = createJson.result.structuredContent.id;
    expect(noteId).toBeTruthy();

    const membersRes = await callWorker("/mcp", {
      method: "POST",
      headers: { ...mcpHeaders, "Mcp-Name": "list_company_members" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "list_company_members",
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(membersRes.status).toBe(200);
    const membersJson = (await membersRes.json()) as {
      result: { isError?: boolean; structuredContent: { members: Array<{ email: string; role: string }> } };
    };
    expect(membersJson.result.isError).not.toBe(true);
    expect(membersJson.result.structuredContent.members).toEqual([
      expect.objectContaining({ email: "uzma-e2e@example.test", role: "admin" }),
    ]);
  }, 20_000);
});
