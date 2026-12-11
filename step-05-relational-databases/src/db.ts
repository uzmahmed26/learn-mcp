import type { Client } from "pg";

export type DbEnv = {
  DATABASE_URL?: string;
};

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
