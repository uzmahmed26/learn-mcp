import type { Client } from "pg";

export type DbEnv = {
  // Worker path (Step 06): pooled through Cloudflare Hyperdrive.
  HYPERDRIVE?: { connectionString: string };
  // Local scripts only (migrations/seed as the owner role); the Worker never
  // reads DATABASE_URL after the Hyperdrive cutover.
  DATABASE_URL?: string;
};

export function requireHyperdriveConnectionString(env: DbEnv): string {
  const url = env.HYPERDRIVE?.connectionString?.trim();
  if (!url) {
    throw new Error(
      "Hyperdrive binding HYPERDRIVE is not configured. Bind a Hyperdrive config in cloudflare.config.ts (and set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE for local dev).",
    );
  }
  return url;
}

export function requireDatabaseUrl(env: DbEnv): string {
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      "DATABASE_URL is not configured. Set it in .dev.vars locally or as a Cloudflare Worker secret.",
    );
  }
  return url;
}

// Opens a single-request Postgres client with an attached error listener so a
// dropped Neon connection is logged rather than crashing as an unhandled error.
// pg is imported lazily: it is a CommonJS Node driver that the Workers test
// runner cannot load at module scope, and no tool needs it until a query runs.
export async function withPgClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const { Client } = await import("pg");
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch((err) => {
      console.error("Failed to close Postgres client:", err);
    });
  }
}
