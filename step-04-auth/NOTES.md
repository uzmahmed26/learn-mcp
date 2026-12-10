https://learn-mcp-step-04.uzmahmed26.workers.dev/mcp

https://youtu.be/iTvwpUrO_q0

# Step 04 — Adding Authorization with Better Auth and D1

## Implementation summary

Protected the Stockroom notes MCP server with OAuth 2.1 via Better Auth (`@better-auth/mcp`, `@better-auth/cimd`, `jwt()`, and `organization()`) backed by Cloudflare D1 (`learn-mcp-step-04-auth`).

- **Discovery and challenges:** Unauthenticated requests to `/mcp` return `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-04.uzmahmed26.workers.dev/.well-known/oauth-protected-resource/mcp"`. RFC 9728 protected-resource metadata and RFC 8414 authorization-server metadata are served at `/.well-known/*`.
- **Client registration (CIMD + DCR fallback):** Advertises `client_id_metadata_document_supported: true` using `@better-auth/cimd` with `mcp-2026-07-28`. When `CIMD_FETCH_SERVICE_URL` is configured, CIMD documents are fetched via the HMAC-signed external Node service (`cimd-fetch-service/`); otherwise the Worker uses a direct `redirect: "manual"` fetcher that validates public HTTPS URLs, strips sensitive headers (`Authorization`, `Cookie`), refuses all redirects (`301`, `302`, `303`, `307`, `308`, `redirected`, `opaqueredirect`), and permits `304 Not Modified` for `If-None-Match` cache revalidation. Dynamic Client Registration (`allowDynamicClientRegistration: true`) remains enabled as the fallback allowed by the spec for clients that do not use CIMD.
- **Companies, roles, and tenant isolation:** First sign-up automatically creates a personal company in D1 (`organization` + `member` with `owner` role). After sign-in, `/select-company` sets the active organization, which becomes the OAuth `consentReferenceId` and the `org` claim in the JWT access token. Every `/mcp` request verifies the JWT (`issuer`, `audience` = `<origin>/mcp`, `sub`, `org`), then re-reads current membership and role from D1 (`resolveIdentity`), rejecting removed members with `403`. All note keys in Workers KV are prefixed with `org:<orgId>:user:<userId>:note:<noteId>`, and `list_company_members` enforces an admin-only role check returning `403 Forbidden` for `member`.
- **Security review and CORS:** Added `OPTIONS` preflight and public CORS headers (exposing `WWW-Authenticate`, `MCP-Protocol-Version`, `Mcp-Session-Id`) strictly on `/mcp`, `/.well-known/*`, and public OAuth endpoints (`/api/auth/jwks`, `/api/auth/oauth2/token`, `/api/auth/oauth2/register`, `/api/auth/oauth2/introspect`, `/api/auth/oauth2/revoke`, `/api/auth/oauth2/userinfo`), while keeping cookie-authenticated sign-in/consent/organization endpoints same-origin only. Verified `verifyJWT` fails closed (`401 invalid_token`) on malformed, wrong-audience, or missing-`org` tokens, and added automated tests for `301`/`302`/`303`/`307`/`308` refusal and `304` passthrough.

## Enterprise-Managed Authorization vs SSO (Prompt 9 notes)

- **SSO (`@better-auth/sso`):** Proves *who* an individual employee is via their company's identity provider (OIDC or SAML) during interactive browser login, after which the user still completes the connector's OAuth consent screen and our server enforces company membership and roles (`member` / `admin`).
- **Enterprise-Managed Authorization:** Allows a company's IT identity provider (e.g., Okta or Microsoft Entra ID) to authorize the MCP client once for approved employees without per-user consent screens, issuing an Identity Assertion JWT Authorization Grant (ID-JAG) that the client exchanges at our authorization server (`urn:ietf:params:oauth:grant-type:jwt-bearer`) for an access token.
- **What our auth server would need for ID-JAG:** Verify the ID-JAG signature against the company identity provider's published JWKS, validate `iss`, `aud`, `exp`, and `jti`, map the assertion's subject/email to an existing user and company membership in D1, and issue a short-lived audience-bound access token with the `org` claim. `@better-auth/mcp` / `@better-auth/oauth-provider` v1.7.30 does not yet support the ID-JAG `jwt-bearer` extension grant out of the box, so it was documented rather than built.

## Testing and verification

- `npm run typecheck` (`wrangler types && tsc`): passed with 0 errors.
- `npm test`: passed — 59 Worker tests across 4 files (`src/auth.test.ts` 11, `src/oauth-e2e.test.ts` 5, `src/cimd-fetch.test.ts` 28, `src/index.test.ts` 15), 26 CIMD service tests, and 10 listen-router tests.
- Deployed Worker (`https://learn-mcp-step-04.uzmahmed26.workers.dev`) live checks:
  - `OPTIONS /mcp` → `204` with CORS headers and `Access-Control-Expose-Headers: WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id`.
  - `POST /mcp` (unauthenticated) → `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-04.uzmahmed26.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - `GET /.well-known/oauth-protected-resource/mcp` → `200` with `resource` and `authorization_servers`.
  - `GET /.well-known/oauth-authorization-server` → `200` with `client_id_metadata_document_supported: true`.
  - `GET /api/auth/oauth2/authorize` with ChatGPT CIMD (`client_id=https://chatgpt.com/oauth/client.json`) → `302` redirect to `/sign-in`.
- Client verification pending manual testing and screenshots: `claude.png` and `chatgpt.png`.

## Reflection

What I learned: I learned how to protect a remote MCP server using OAuth 2.1 and Better Auth on Cloudflare Workers and D1, how CIMD and DCR client registration work, and why company ID (`org`) must come from a verified token while roles are re-checked from the database on every request.
What was hard and how I got past it: The hardest part was debugging why live CIMD authorization failed in production when the external CIMD fetch service secret wasn't set, and verifying the full OAuth PKCE flow end-to-end; I added a redirect-refusing direct Worker CIMD fetcher with explicit 301/302/303/307/308 and 304 tests, added public CORS preflight handling, and wrote an end-to-end OAuth test against the real D1 schema before redeploying.
What I will learn next: Next, I will learn how to move business data out of Workers KV into Neon serverless Postgres with relational schemas and normal forms in Step 05.
