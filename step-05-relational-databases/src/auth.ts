import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { drizzle } from "drizzle-orm/d1";
import * as authSchema from "./auth-schema";
import { selectCimdFetcher } from "./cimd-fetch";

export type AuthEnv = {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  CIMD_FETCH_SERVICE_URL?: string;
  CIMD_FETCH_HMAC_SECRET?: string;
};

export function createAuth(env: AuthEnv) {
  const baseURL = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const resource = `${baseURL}/mcp`;

  return betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(drizzle(env.DB, { schema: authSchema }), {
      provider: "sqlite",
      schema: authSchema,
    }),
    // The token endpoint is served by the provider plugin, not the JWT plugin.
    disabledPaths: ["/token"],
    // No password or social login is configured here: sign-in uses an
    // email-based demo flow in pages.ts. Swap in your real method (step 9: SSO).
    emailAndPassword: { enabled: true },
    plugins: [
      // Companies. Every user gets a personal company on first sign-in
      // (see databaseHooks below) and may belong to several.
      organization({
        allowUserToCreateOrganization: true,
      }),
      // Signs access tokens as JWTs. Do not also set the JWT on responses.
      jwt({
        disableSettingJwtHeader: true,
        jwt: { issuer: baseURL, audience: resource },
      }),
      // Client ID Metadata Documents: the client_id is an https URL that hosts
      // the client's metadata. Uses the external CIMD fetch service when
      // configured, or a direct redirect-refusing Worker fetch otherwise.
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource: selectCimdFetcher(env),
      }),
      // The OAuth 2.1 authorization server for MCP clients.
      mcp({
        // Current clients use CIMD; leave DCR available only for older clients.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,
        // After login, send the user to pick which company this connection
        // is for. The choice is stored as the consent reference and ends up
        // as the `org` claim of the access token.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ isContinuation }) => !isContinuation,
          // The company picked on /select-company (set-active) becomes the
          // consent reference, then the `org` claim of the token.
          consentReferenceId: async ({ session }) =>
            typeof session.activeOrganizationId === "string"
              ? session.activeOrganizationId
              : undefined,
        },
        customAccessTokenClaims: ({ referenceId }) => ({
          org: referenceId ?? undefined,
        }),
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            // First sign-in: create the user's personal company, owner role.
            const orgId = crypto.randomUUID();
            const now = Date.now();
            await env.DB.batch([
              env.DB
                .prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?1, ?2, ?3, ?4)")
                .bind(orgId, `${user.name || user.email}'s company`, `personal-${orgId}`, now),
              env.DB
                .prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?1, ?2, ?3, 'owner', ?4)")
                .bind(crypto.randomUUID(), orgId, user.id, now),
            ]);
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
