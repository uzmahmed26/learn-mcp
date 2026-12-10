import { AsyncLocalStorage } from "node:async_hooks";

// Who is calling, as established by the server (never by a tool argument).
// userId and orgId come from the verified access token; role is looked up in
// the membership table on every request (see resolve-identity.ts).
export type Role = "member" | "admin";

export type Identity = {
  userId: string;
  orgId: string;
  role: Role;
};

// The MCP handler is created once at module level, so the identity for the
// current request travels in AsyncLocalStorage instead of a module variable.
// A module variable would be shared by concurrent requests from different users.
const identityStore = new AsyncLocalStorage<Identity>();

export function runWithIdentity<T>(identity: Identity, fn: () => T): T {
  return identityStore.run(identity, fn);
}

export function currentIdentity(): Identity {
  const identity = identityStore.getStore();
  if (!identity) {
    // Fail closed: a tool running without an identity must never touch data.
    throw new Error("No authenticated identity is available for this request.");
  }
  return identity;
}

export const forbiddenPrefix = "403 Forbidden";

// Role check used inside tool handlers. Hiding a tool is not authorization:
// the check has to run on every call.
export function adminOnlyDenial(identity: Identity): string | null {
  if (identity.role === "admin") return null;
  return `${forbiddenPrefix}: this tool is only available to company admins. Your role is "${identity.role}".`;
}
