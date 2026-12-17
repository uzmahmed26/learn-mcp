import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withPgClient } from "./db";
import { forTenant } from "./for-tenant";

// Planted-bug demonstrations (book lesson 19.12). These tests deliberately
// break the protection, prove each break is observable, and restore it —
// they are opt-in because they mutate policies on the dev branch:
//   STEP06_PLANT_BUGS=1 npm run test:planted-bugs
// Requires the same TEST_DATABASE_URL / TEST_OWNER_DATABASE_URL as the matrix.
const clean = (v: string | undefined) => {
  const url = v?.trim() ?? "";
  return url && !url.includes("ep-example") ? url : "";
};
const connectorUrl = clean(process.env.TEST_DATABASE_URL);
const ownerUrl = clean(process.env.TEST_OWNER_DATABASE_URL);
const live = Boolean(connectorUrl && ownerUrl);
const enabled = live && process.env.STEP06_PLANT_BUGS?.trim() === "1";

const ORG_A = "plant-org-a";
const ORG_B = "plant-org-b";

async function seedOrg(client: Client, org: string, orderId: string) {
  await forTenant(client, org, async (tx) => {
    await tx.query("DELETE FROM order_items WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM orders WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM products WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM customers WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM categories WHERE org_id = $1", [org]);
    await tx.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust-plant', 'Plant Customer', 'plant@example.test', 'Karachi')",
      [org],
    );
    await tx.query(
      "INSERT INTO categories (org_id, category_id, name, department) VALUES ($1, 'cat-plant', 'Plant', 'Plant')",
      [org],
    );
    await tx.query(
      "INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price_cents) VALUES ($1, 'prod-plant', 'cat-plant', 'SKU-PLANT', 'Plant Product', 100)",
      [org],
    );
    await tx.query(
      "INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, 'cust-plant', '2026-12-01', 'shipped')",
      [org, orderId],
    );
    await tx.query(
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price_cents) VALUES ($1, $2, 'prod-plant', 1, 100)",
      [org, orderId],
    );
  });
}

async function wipeOrg(client: Client, org: string) {
  await forTenant(client, org, async (tx) => {
    await tx.query("DELETE FROM order_items WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM orders WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM products WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM customers WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM categories WHERE org_id = $1", [org]);
  });
}

describe.skipIf(!enabled)("planted bugs (opt-in, STEP06_PLANT_BUGS=1)", () => {
  beforeAll(async () => {
    await withPgClient(ownerUrl, async (client) => {
      await seedOrg(client, ORG_A, "ord-plant-a");
      await seedOrg(client, ORG_B, "ord-plant-b");
    });
  }, 60_000);

  afterAll(async () => {
    await withPgClient(ownerUrl, async (client) => {
      await client.query("DROP POLICY IF EXISTS step06_bug_with_check_true ON orders").catch(() => {});
      await wipeOrg(client, ORG_A);
      await wipeOrg(client, ORG_B);
    }).catch(() => {});
  }, 60_000);

  it("bug 1: an INSERT policy WITH CHECK (true) lets A write B's row — the matrix cross-tenant insert check catches it", async () => {
    await withPgClient(ownerUrl, async (owner) => {
      await owner.query(
        "CREATE POLICY step06_bug_with_check_true ON orders FOR INSERT TO PUBLIC WITH CHECK (true)",
      );
    });
    try {
      // With the bug planted, the insert the matrix expects to be refused succeeds.
      await withPgClient(connectorUrl, async (client) => {
        await forTenant(client, ORG_A, async (tx) => {
          await tx.query(
            `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ord-plant-bug1', 'cust-plant', '2026-12-01', 'pending')`,
            [ORG_B],
          );
        });
      });
    } finally {
      await withPgClient(ownerUrl, async (owner) => {
        await owner.query("DROP POLICY IF EXISTS step06_bug_with_check_true ON orders");
        await forTenant(owner, ORG_B, async (tx) => {
          await tx.query("DELETE FROM orders WHERE order_id = 'ord-plant-bug1'");
        });
      });
    }
  }, 60_000);

  it("bug 2: a session-level SET (outside forTenant) leaks the tenant to the next transaction — the matrix no-tenant check catches it", async () => {
    await withPgClient(connectorUrl, async (client) => {
      // The old Step 05 pattern: session-level SET outside a transaction scope.
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, false)", [ORG_A]);
      await client.query("COMMIT");

      await client.query("BEGIN");
      try {
        // Next transaction on the same pooled connection, nothing set: with
        // the bug, company A's rows are still visible. The matrix expects 0.
        const res = await client.query<{ count: number }>(
          "SELECT COUNT(*)::INT AS count FROM orders",
        );
        expect(res.rows[0]?.count).toBeGreaterThan(0);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        await client.query("SELECT set_config('app.tenant_id', '', false)").catch(() => {});
      }
    });
  }, 60_000);

  it("bug 3: a query with no org_id WHERE inside forTenant still hides B's rows — the matrix misses it, the org_id query guard catches it", async () => {
    const sql = "SELECT order_id FROM orders ORDER BY order_date DESC, order_id DESC";
    await withPgClient(connectorUrl, async (client) => {
      await forTenant(client, ORG_A, async (tx) => {
        const res = await tx.query<{ order_id: string }>(sql);
        // RLS hides company B, so the data matrix alone sees nothing wrong...
        expect(res.rows.length).toBeGreaterThan(0);
        expect(res.rows.every((r) => r.order_id === "ord-plant-a")).toBe(true);
      });
    });
    // ...but the query check fails this SQL: no org_id = $1 filter.
    expect(sql).not.toMatch(/org_id\s*=\s*\$1/);
  }, 60_000);
});
