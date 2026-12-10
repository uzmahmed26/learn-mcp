// Used only by the Better Auth CLI to generate the D1 schema:
//   npx auth generate --config src/auth-cli.ts --output migrations/0001_auth.sql
// Then apply it:
//   npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
//   npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
// The CLI cannot see Worker bindings, so it gets a placeholder database.
import { createAuth } from "./auth";

export const auth = createAuth({
  DB: {} as D1Database,
  BETTER_AUTH_SECRET: `${crypto.randomUUID()}${crypto.randomUUID()}`,
  BETTER_AUTH_URL: "http://localhost:8787",
});
