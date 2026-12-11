import { env } from "cloudflare:workers";
import { createWorker, type Authenticator } from "./index";

// Tests do not run the real OAuth flow. They swap in a fake authenticator that
// reads "who is calling" from headers, but everything after authentication
// (role lookup in D1, scoped KV keys, admin check) is the real production code.

// The Worker test runtime gets its D1 binding from cloudflare.config.ts
// (see the Workers project in vitest.config.mts).
const schema = [
  "CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL)",
];

export const users = {
  alice: { id: "user-alice", name: "Alice", email: "alice@a.example" },
  bob: { id: "user-bob", name: "Bob", email: "bob@a.example" },
  carol: { id: "user-carol", name: "Carol", email: "carol@b.example" },
};

export async function seedDatabase() {
  for (const statement of schema) await env.DB.prepare(statement).run();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM member"),
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM organization"),
    ...["org-a", "org-b"].map((id) =>
      env.DB.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?1, ?2, ?3, ?4)")
        .bind(id, id, id, Date.now())),
    ...Object.values(users).map((u) =>
      env.DB.prepare("INSERT INTO user (id, name, email) VALUES (?1, ?2, ?3)").bind(u.id, u.name, u.email)),
    env.DB.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m1','org-a','user-alice','owner',?1)").bind(Date.now()),
    env.DB.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m2','org-a','user-bob','member',?1)").bind(Date.now()),
    env.DB.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m3','org-b','user-carol','owner',?1)").bind(Date.now()),
  ]);
}

const fakeAuthenticator: Authenticator = async (request) => {
  if (request.headers.get("x-test-anonymous")) {
    return new Response("{}", { status: 401, headers: { "www-authenticate": "Bearer" } });
  }
  return {
    userId: request.headers.get("x-test-user") ?? users.alice.id,
    orgId: request.headers.get("x-test-org") ?? "org-a",
  };
};

const testWorker = createWorker(fakeAuthenticator);

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

// Send a request as a given user and company. Defaults to Alice in org-a.
export function fetchAs(
  request: Request,
  who: { userId?: string; orgId?: string; anonymous?: boolean } = {},
): Promise<Response> {
  const headers = new Headers(request.headers);
  if (who.userId) headers.set("x-test-user", who.userId);
  if (who.orgId) headers.set("x-test-org", who.orgId);
  if (who.anonymous) headers.set("x-test-anonymous", "1");
  return testWorker.fetch(new Request(request, { headers }), env, ctx);
}
