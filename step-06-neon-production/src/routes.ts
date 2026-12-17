import { createAuth } from "./auth";
import { consentPage, selectCompanyPage, signInPage } from "./pages";
import type { VerifiedToken } from "./index";

const PUBLIC_CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID",
  "access-control-expose-headers": "WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id",
  "access-control-max-age": "86400",
};

const PUBLIC_CORS_PATHS = new Set([
  "/mcp",
  "/api/auth/jwks",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/introspect",
  "/api/auth/oauth2/revoke",
  "/api/auth/oauth2/userinfo",
]);

export function isPublicCorsPath(pathname: string): boolean {
  return pathname.startsWith("/.well-known/") || PUBLIC_CORS_PATHS.has(pathname);
}

export function withPublicCors(request: Request, response: Response): Response {
  const pathname = new URL(request.url).pathname;
  if (!isPublicCorsPath(pathname)) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(PUBLIC_CORS_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function preflightResponse(request: Request): Response | null {
  if (request.method !== "OPTIONS") return null;
  if (!isPublicCorsPath(new URL(request.url).pathname)) return null;
  return new Response(null, { status: 204, headers: PUBLIC_CORS_HEADERS });
}

function origin(workerEnv: Env): string {
  return (workerEnv as unknown as { BETTER_AUTH_URL: string }).BETTER_AUTH_URL.replace(/\/$/, "");
}

function authFor(workerEnv: Env) {
  return createAuth(workerEnv as unknown as Parameters<typeof createAuth>[0]);
}

// 401 challenge that tells the MCP client where to find the protected-resource
// metadata (RFC 9728), which in turn names the authorization server.
export function challenge(workerEnv: Env, error?: string): Response {
  const base = origin(workerEnv);
  const params = [`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`];
  if (error) params.push(`error="${error}"`);
  return new Response(JSON.stringify({ error: error ?? "unauthorized" }), {
    status: 401,
    headers: {
      "content-type": "application/json",
      "www-authenticate": `Bearer ${params.join(", ")}`,
    },
  });
}

export async function authenticateRequest(request: Request, workerEnv: Env): Promise<VerifiedToken | Response> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return challenge(workerEnv);

  const base = origin(workerEnv);
  const auth = authFor(workerEnv);
  let payload: Record<string, unknown> | null = null;
  try {
    const verified = await auth.api.verifyJWT({ body: { token: match[1], issuer: base } });
    payload = verified.payload;
  } catch {
    return challenge(workerEnv, "invalid_token");
  }
  if (!payload) return challenge(workerEnv, "invalid_token");

  const aud = payload.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(`${base}/mcp`)) return challenge(workerEnv, "invalid_token");

  const userId = typeof payload.sub === "string" ? payload.sub : null;
  const orgId = typeof payload.org === "string" ? payload.org : null;
  // No company chosen at connect time means no access.
  if (!userId || !orgId) return challenge(workerEnv, "invalid_token");
  return { userId, orgId };
}

export async function handleAuthRoutes(request: Request, workerEnv: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const base = origin(workerEnv);

  if (request.method === "GET" && url.pathname === "/sign-in") return signInPage();
  if (request.method === "GET" && url.pathname === "/select-company") return selectCompanyPage();
  if (request.method === "GET" && url.pathname === "/consent") return consentPage();

  if (
    url.pathname === "/.well-known/oauth-protected-resource"
    || url.pathname === "/.well-known/oauth-protected-resource/mcp"
  ) {
    return Response.json({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
    });
  }

  // These discovery endpoints are mounted at the origin root, unlike the
  // regular authentication routes under /api/auth.
  if (
    url.pathname.startsWith("/.well-known/oauth-authorization-server")
    || url.pathname.startsWith("/.well-known/openid-configuration")
  ) {
    return authFor(workerEnv).handler(request);
  }

  if (url.pathname.startsWith("/api/auth/")) {
    return authFor(workerEnv).handler(request);
  }

  return null;
}
