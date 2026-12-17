import type { Identity, Role } from "./identity";

// Better Auth exposes camelCase fields while the SQLite schema uses snake_case.

type MemberRow = { role: string };

function toRole(value: string): Role {
  // The plugin stores comma-separated roles; treat anything that is not
  // exactly "admin" or "owner" as the least-privileged role.
  const roles = value.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// Called on EVERY /mcp request. The token says which company was chosen at
// connect time; the database says whether this user is still a member and
// what role they hold now. A demoted or removed user loses access immediately
// instead of when the token expires.
export async function lookupRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare("SELECT role FROM member WHERE user_id = ?1 AND organization_id = ?2 LIMIT 1")
    .bind(userId, orgId)
    .first<MemberRow>();
  return row ? toRole(row.role) : null;
}

export async function resolveIdentity(db: D1Database, userId: string, orgId: string): Promise<Identity | null> {
  const role = await lookupRole(db, userId, orgId);
  return role ? { userId, orgId, role } : null;
}

export type CompanyMember = { userId: string; name: string; email: string; role: Role };

// Only ever called with the orgId of the verified identity.
export async function listCompanyMembers(db: D1Database, orgId: string): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      `SELECT u.id AS userId, u.name AS name, u.email AS email, m.role AS role
       FROM member m JOIN user u ON u.id = m.user_id
       WHERE m.organization_id = ?1
       ORDER BY u.name`,
    )
    .bind(orgId)
    .all<{ userId: string; name: string; email: string; role: string }>();
  return results.map((r) => ({ ...r, role: toRole(r.role) }));
}
