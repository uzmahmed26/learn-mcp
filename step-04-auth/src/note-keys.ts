import type { Identity } from "./identity";

// KV keys look like: org:<orgId>:user:<userId>:note:<noteId>
// Every read, write, delete and list goes through these helpers, so a user can
// only ever address their own prefix.

function safeSegment(label: string, value: string): string {
  // ":" would let one user's segment run into another prefix. Better Auth IDs
  // never contain it, so refuse anything unexpected instead of escaping it.
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(`Unsafe ${label} for a storage key.`);
  }
  return value;
}

export function notePrefix(identity: Identity): string {
  return `org:${safeSegment("company ID", identity.orgId)}:user:${safeSegment("user ID", identity.userId)}:note:`;
}

export function noteKey(identity: Identity, noteId: string): string {
  return `${notePrefix(identity)}${safeSegment("note ID", noteId)}`;
}
