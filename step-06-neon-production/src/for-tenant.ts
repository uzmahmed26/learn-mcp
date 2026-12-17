import type { Client } from "pg";

// Runs fn inside one transaction with the tenant set for that transaction only.
// set_config(..., true) is transaction-local: when the transaction commits or
// rolls back the setting disappears, so a pooled Hyperdrive/Neon connection can
// never carry one company's setting into the next request (book lesson 19.9).
// The orgId always comes from the verified token (resolved against D1 on every
// request), never from tool input, and is always sent as a parameter.
export async function forTenant<T>(
  client: Client,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
