// Used only by the Better Auth CLI to generate the D1 schema:
//   npx auth generate --config src/auth-cli.ts --output migrations/0001_auth.sql
// Then apply it:
//   npx cf d1 migrations apply 83b92253-825e-4636-88f5-16786d9f1873 --dir migrations --local
//   npx cf d1 migrations apply 83b92253-825e-4636-88f5-16786d9f1873 --dir migrations --remote
// The CLI cannot see Worker bindings, so it gets a placeholder database.
import { createAuth } from "./auth";

export const auth = createAuth({
  DB: {} as D1Database,
  BETTER_AUTH_SECRET: `${crypto.randomUUID()}${crypto.randomUUID()}`,
  BETTER_AUTH_URL: "http://localhost:8787",
});
