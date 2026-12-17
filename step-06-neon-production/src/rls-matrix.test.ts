import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withPgClient } from "./db";
import { forTenant } from "./for-tenant";
import { createOrder, CreateOrderError, getSalesSummary, listOrders } from "./orders";

// Live data matrix (book lesson 19.12): act as company A against every table
// and tool and prove company B's rows are unreachable, with migrations
// 005-007 applied to the dev branch. Runs only when both URLs are configured:
//   TEST_DATABASE_URL        - step06_connector (NOBYPASSRLS) on the dev branch
//   TEST_OWNER_DATABASE_URL  - owner role, used only to seed/check fixtures
const clean = (v: string | undefined) => {
  const url = v?.trim() ?? "";
  return url && !url.includes("ep-example") ? url : "";
};
const connectorUrl = clean(process.env.TEST_DATABASE_URL);
const ownerUrl = clean(process.env.TEST_OWNER_DATABASE_URL);
const live = Boolean(connectorUrl && ownerUrl);

const ORG_A = "matrix-org-a";
const ORG_B = "matrix-org-b";
const ORDER_A = "ord-matrix-a";
const ORDER_B = "ord-matrix-b";

const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "staging.flat_sales",
] as const;

async function seedOrg(client: Client, org: string, marker: string, orderId: string) {
  await forTenant(client, org, async (tx) => {
    await tx.query("DELETE FROM order_items WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM orders WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM products WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM customers WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM categories WHERE org_id = $1", [org]);
    await tx.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [org]);

    await tx.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust-matrix', $2, $3, 'Karachi')",
      [org, `${marker} Customer`, `${marker.toLowerCase()}@example.test`],
    );
    await tx.query(
      "INSERT INTO categories (org_id, category_id, name, department) VALUES ($1, 'cat-matrix', $2, 'Matrix')",
      [org, `${marker} Category`],
    );
    await tx.query(
      `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price_cents)
       VALUES ($1, 'prod-matrix', 'cat-matrix', $2, $3, 1234)`,
      [org, `SKU-${marker}`, `${marker} Product`],
    );
    await tx.query(
      "INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, 'cust-matrix', '2026-12-01', 'shipped')",
      [org, orderId],
    );
    await tx.query(
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price_cents) VALUES ($1, $2, 'prod-matrix', 2, 1234)",
      [org, orderId],
    );
    await tx.query(
      `INSERT INTO staging.flat_sales (
         row_id, org_id, order_id, order_date, order_status, customer_id, customer_name,
         customer_email, customer_city, product_codes, product_names, category_names,
         category_departments, catalog_prices_cents, unit_prices_cents, quantities
       ) VALUES (9001, $1, $2, '2026-12-01', 'shipped', 'cust-matrix', $3,
         'matrix@example.test', 'Karachi', 'SKU-X', 'Matrix', 'Matrix', 'Matrix', '1234', '1234', '2')`,
      [org, orderId, `${marker} Customer`],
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
    await tx.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [org]);
  });
}

describe.skipIf(!live)("live RLS data matrix (dev branch, migrations 005-007 applied)", () => {
  beforeAll(async () => {
    await withPgClient(ownerUrl, async (client) => {
      await seedOrg(client, ORG_A, "LEAK-A", ORDER_A);
      await seedOrg(client, ORG_B, "LEAK-B", ORDER_B);
      // A product that exists only in company B: create_order as A must not find it.
      await forTenant(client, ORG_B, async (tx) => {
        await tx.query(
          `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price_cents)
           VALUES ($1, 'prod-b-only', 'cat-matrix', 'SKU-B-ONLY', 'B Only Product', 500)
           ON CONFLICT (org_id, product_id) DO NOTHING`,
          [ORG_B],
        );
      });
    });
  }, 60_000);

  afterAll(async () => {
    await withPgClient(ownerUrl, async (client) => {
      await wipeOrg(client, ORG_A);
      await wipeOrg(client, ORG_B);
    }).catch(() => {});
  }, 60_000);

  it("connector role has no BYPASSRLS and no TRUNCATE/UPDATE/DELETE/CREATE privileges", async () => {
    await withPgClient(ownerUrl, async (client) => {
      const role = await client.query<{ rolbypassrls: boolean }>(
        "SELECT rolbypassrls FROM pg_roles WHERE rolname = 'step06_connector'",
      );
      expect(role.rows[0]?.rolbypassrls).toBe(false);

      const priv = await client.query<{
        can_truncate: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_insert: boolean;
        can_create_schema: boolean;
      }>(
        `SELECT has_table_privilege('step06_connector', 'orders', 'TRUNCATE') AS can_truncate,
                has_table_privilege('step06_connector', 'orders', 'UPDATE') AS can_update,
                has_table_privilege('step06_connector', 'orders', 'DELETE') AS can_delete,
                has_table_privilege('step06_connector', 'orders', 'INSERT') AS can_insert,
                has_schema_privilege('step06_connector', 'public', 'CREATE') AS can_create_schema`,
      );
      expect(priv.rows[0]).toEqual({
        can_truncate: false,
        can_update: false,
        can_delete: false,
        can_insert: true,
        can_create_schema: false,
      });
    });
  }, 60_000);

  it("as company A, every table shows only company A's rows", async () => {
    await withPgClient(connectorUrl, async (client) => {
      await forTenant(client, ORG_A, async (tx) => {
        for (const table of BUSINESS_TABLES) {
          const res = await tx.query<{ org_id: string }>(`SELECT org_id FROM ${table}`);
          expect(res.rows.length, table).toBeGreaterThan(0);
          expect(res.rows.every((r) => r.org_id === ORG_A), table).toBe(true);
        }
      });
    });
  }, 60_000);

  it("as company A, company B's order id reads as simply not found", async () => {
    await withPgClient(connectorUrl, async (client) => {
      await forTenant(client, ORG_A, async (tx) => {
        const byId = await tx.query("SELECT order_id FROM orders WHERE order_id = $1", [ORDER_B]);
        expect(byId.rows).toEqual([]);
        const own = await tx.query("SELECT order_id FROM orders WHERE order_id = $1", [ORDER_A]);
        expect(own.rows).toHaveLength(1);
      });
    });
  }, 60_000);

  it("with no tenant set, every table is empty and writes are refused (fails closed)", async () => {
    await withPgClient(connectorUrl, async (client) => {
      await client.query("BEGIN");
      try {
        for (const table of BUSINESS_TABLES) {
          const res = await client.query<{ count: number }>(
            `SELECT COUNT(*)::INT AS count FROM ${table}`,
          );
          expect(res.rows[0]?.count, table).toBe(0);
        }
        await expect(
          client.query(
            `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ord-notenant', 'cust-matrix', '2026-12-01', 'pending')`,
            [ORG_B],
          ),
        ).rejects.toThrow(/row-level security/i);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
      }
    });
  }, 60_000);

  it("as company A, writing a company B row is refused by WITH CHECK", async () => {
    await withPgClient(connectorUrl, async (client) => {
      await expect(
        forTenant(client, ORG_A, async (tx) => {
          await tx.query(
            `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
             VALUES ($1, 'ord-cross-tenant', 'cust-matrix', '2026-12-01', 'pending')`,
            [ORG_B],
          );
        }),
      ).rejects.toThrow(/row-level security/i);
    });
  }, 60_000);

  it("connector cannot UPDATE or DELETE at all (privileges withheld)", async () => {
    await withPgClient(connectorUrl, async (client) => {
      await expect(
        forTenant(client, ORG_A, async (tx) => {
          await tx.query("UPDATE orders SET status = 'cancelled' WHERE order_id = $1", [ORDER_A]);
        }),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        forTenant(client, ORG_A, async (tx) => {
          await tx.query("DELETE FROM orders WHERE order_id = $1", [ORDER_A]);
        }),
      ).rejects.toThrow(/permission denied/i);
    });
  }, 60_000);

  it("list_orders and get_sales_summary as A never surface company B markers", async () => {
    await withPgClient(connectorUrl, async (client) => {
      await forTenant(client, ORG_A, async (tx) => {
        const listed = await listOrders(tx, ORG_A, { limit: 50 });
        expect(listed.orders.map((o) => o.orderId)).not.toContain(ORDER_B);
        expect(listed.orders.every((o) => o.customerName.includes("LEAK-A"))).toBe(true);

        const summary = await getSalesSummary(tx, ORG_A, { groupBy: "customer", limit: 50 });
        const names = summary.rows.map((r) => String(r.customer_name ?? ""));
        expect(names.some((n) => n.includes("LEAK-B"))).toBe(false);
      });
    });
  }, 60_000);

  it("create_order copies the catalog price, is atomic, and cannot use another company's product", async () => {
    await withPgClient(connectorUrl, async (client) => {
      const created = await forTenant(client, ORG_A, (tx) =>
        createOrder(tx, ORG_A, {
          customerId: "cust-matrix",
          orderId: "ord-matrix-created",
          orderDate: "2026-12-12",
          items: [{ productId: "prod-matrix", quantity: 2 }],
        }),
      );
      expect(created.totalDollars).toBe(24.68);
      expect(created.items[0]?.unitPriceDollars).toBe(12.34);

      // Another company's product is indistinguishable from a missing one.
      await expect(
        forTenant(client, ORG_A, (tx) =>
          createOrder(tx, ORG_A, {
            customerId: "cust-matrix",
            orderId: "ord-matrix-cross",
            orderDate: "2026-12-12",
            items: [{ productId: "prod-b-only", quantity: 1 }],
          }),
        ),
      ).rejects.toThrow(CreateOrderError);
      await expect(
        forTenant(client, ORG_A, (tx) =>
          createOrder(tx, ORG_A, {
            customerId: "cust-matrix",
            orderId: "ord-matrix-cross-2",
            orderDate: "2026-12-12",
            items: [{ productId: "prod-does-not-exist", quantity: 1 }],
          }),
        ),
      ).rejects.toThrow("Product not found: prod-does-not-exist. Check the product id and try again.");

      await forTenant(client, ORG_A, async (tx) => {
        const cross = await tx.query(
          "SELECT order_id FROM orders WHERE order_id IN ('ord-matrix-cross', 'ord-matrix-cross-2')",
        );
        expect(cross.rows).toEqual([]);
      });
    });

    // Cleanup the created order (owner, tenant A).
    await withPgClient(ownerUrl, async (client) => {
      await forTenant(client, ORG_A, async (tx) => {
        await tx.query("DELETE FROM order_items WHERE order_id = 'ord-matrix-created'");
        await tx.query("DELETE FROM orders WHERE order_id = 'ord-matrix-created'");
      });
    });
  }, 60_000);
});
