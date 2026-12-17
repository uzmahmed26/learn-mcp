import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import m005 from "../db/migrations/005_connector_role.sql?raw";
import m006 from "../db/migrations/006_row_level_security.sql?raw";
import m007 from "../db/migrations/007_pagination_indexes.sql?raw";
import { forTenant } from "./for-tenant";
import {
  createOrder,
  createOrderInputSchema,
  CreateOrderError,
  decodeCursor,
  encodeCursor,
  getSalesSummary,
  getSalesSummaryInputSchema,
  listOrders,
  listOrdersInputSchema,
  OrdersValidationError,
} from "./orders";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  companyHasSalesData,
  compareDesigns,
  DESIGN_COMPARISONS,
} from "./sales";

type RecordedQuery = { sql: string; params: unknown[] | undefined };
type QueryHandler = (sql: string, params?: unknown[]) => { rows: Array<Record<string, unknown>> };

function recordingClient(handler: QueryHandler = () => ({ rows: [{ ok: true }] })) {
  const calls: RecordedQuery[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return handler(sql, params);
    },
  } as unknown as Client;
  return { calls, client };
}

const orderRow = (n: number) => ({
  order_id: `ord-${n}`,
  order_date: `2026-01-${String(28 - n).padStart(2, "0")}`,
  status: "shipped",
  customer_id: "cust-1",
  customer_name: "Customer",
  city: "Karachi",
  line_count: 1,
  order_total_dollars: 10,
});

function createOrderHandler(sql: string, params?: unknown[]) {
  if (sql.includes("FROM customers WHERE")) {
    return params?.[1] === "cust-missing"
      ? { rows: [] }
      : { rows: [{ customer_id: String(params?.[1]) }] };
  }
  if (sql.includes("FROM orders WHERE")) return { rows: [] };
  if (sql.includes("FROM products WHERE")) {
    return params?.[1] === "prod-missing"
      ? { rows: [] }
      : {
          rows: [{
            product_id: String(params?.[1]),
            sku: "SKU-TEST",
            catalog_price_cents: 2500,
          }],
        };
  }
  return { rows: [] };
}

describe("Step 06 migrations: connector role, minimum grants, forced RLS", () => {
  it("creates step06_connector with NOBYPASSRLS in SQL, never via neon_superuser", () => {
    expect(m005).toContain("CREATE ROLE step06_connector WITH LOGIN NOBYPASSRLS");
    expect(m005).not.toContain("GRANT step06_connector TO neon_superuser");
    expect(m005).not.toContain("GRANT ALL");
  });

  it("grants only the minimum: SELECT broadly, INSERT only orders/order_items, never TRUNCATE/CREATE/UPDATE/DELETE", () => {
    expect(m005).toContain("GRANT SELECT ON customers");
    expect(m005).toContain("GRANT SELECT ON staging.flat_sales");
    expect(m005).toContain("GRANT SELECT, INSERT ON orders");
    expect(m005).toContain("GRANT SELECT, INSERT ON order_items");
    expect(m005).not.toContain("GRANT UPDATE");
    expect(m005).not.toContain("GRANT DELETE");
    expect(m005).not.toContain("GRANT TRUNCATE");
    expect(m005).not.toContain("GRANT CREATE");
  });

  it("enables and forces RLS on all six business tables with fail-closed tenant policies", () => {
    expect(m006.match(/ENABLE ROW LEVEL SECURITY/g)).toHaveLength(6);
    expect(m006.match(/FORCE ROW LEVEL SECURITY/g)).toHaveLength(6);
    expect(m006.match(/FOR ALL TO PUBLIC/g)).toHaveLength(6);
    expect(m006).toContain("USING (org_id = current_setting('app.tenant_id', true))");
    expect(m006).toContain("WITH CHECK (org_id = current_setting('app.tenant_id', true))");
    // Planted-bug guard: a permissive WITH CHECK (true) must never ship.
    expect(m006).not.toContain("WITH CHECK (true)");
  });

  it("indexes the pagination path", () => {
    expect(m007).toContain("orders_tenant_date_idx");
    expect(m007).toContain("order_items_tenant_product_idx");
  });
});

describe("forTenant transaction helper", () => {
  it("sets the tenant from a parameter inside the transaction, then commits", async () => {
    const { calls, client } = recordingClient();
    const result = await forTenant(client, "org-1", async (tx) => {
      await tx.query("SELECT 1");
      return 42;
    });
    expect(result).toBe(42);
    expect(calls.map((c) => c.sql)).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', $1, true)",
      "SELECT 1",
      "COMMIT",
    ]);
    expect(calls[1].params).toEqual(["org-1"]);
    // The company is a parameter, never interpolated into the SQL text.
    expect(calls[1].sql).not.toContain("org-1");
  });

  it("rolls back when the tool body throws", async () => {
    const { calls, client } = recordingClient();
    await expect(
      forTenant(client, "org-1", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls.map((c) => c.sql)).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', $1, true)",
      "ROLLBACK",
    ]);
  });
});

describe("list_orders", () => {
  it("requests limit+1 rows and exposes a cursor to the next page", async () => {
    const { calls, client } = recordingClient(() => ({
      rows: [orderRow(1), orderRow(2), orderRow(3)],
    }));
    const result = await listOrders(client, "org-1", { limit: 2 });
    expect(result.orders).toHaveLength(2);
    expect(result.page).toMatchObject({ limit: 2, count: 2, hasNextPage: true });
    expect(result.page.nextCursor).not.toBeNull();
    expect(decodeCursor(result.page.nextCursor!)).toEqual({
      orderDate: "2026-01-26",
      orderId: "ord-2",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual(["org-1", 3]);
    expect(calls[0].sql).toContain("o.org_id = $1");
  });

  it("applies the cursor as a tuple comparison in DESC order", async () => {
    const { calls, client } = recordingClient(() => ({ rows: [] }));
    const cursor = encodeCursor("2026-01-05", "ord-9");
    const result = await listOrders(client, "org-1", { limit: 5, cursor });
    expect(result.page.hasNextPage).toBe(false);
    expect(result.page.nextCursor).toBeNull();
    expect(calls[0].sql).toContain("(o.order_date, o.order_id) <");
    expect(calls[0].params).toEqual(["org-1", "2026-01-05", "ord-9", 6]);
  });

  it("rejects an invalid cursor with a recoverable validation error", async () => {
    const { client } = recordingClient();
    await expect(listOrders(client, "org-1", { limit: 5, cursor: "@@@" }))
      .rejects.toThrow(OrdersValidationError);
    await expect(listOrders(client, "org-1", { limit: 5, cursor: "aGVsbG8" }))
      .rejects.toThrow(/Invalid cursor/);
  });

  it("rejects dateFrom after dateTo", async () => {
    const { client } = recordingClient();
    await expect(
      listOrders(client, "org-1", { limit: 5, dateFrom: "2026-02-01", dateTo: "2026-01-01" }),
    ).rejects.toThrow(/dateFrom must be on or before dateTo/);
  });
});

describe("get_sales_summary", () => {
  it.each(["month", "product", "customer"] as const)(
    "runs a fixed org-scoped query for groupBy=%s with totals",
    async (groupBy) => {
      const { calls, client } = recordingClient((sql) =>
        sql.includes("GROUP BY")
          ? { rows: [{ ok: true }] }
          : { rows: [{ order_count: 3, units_sold: 9, revenue_dollars: 12.5 }] },
      );
      const result = await getSalesSummary(client, "org-1", { groupBy, limit: 5 });
      expect(result.groupBy).toBe(groupBy);
      expect(result.rows).toEqual([{ ok: true }]);
      expect(result.totals).toEqual({ orderCount: 3, unitsSold: 9, revenueDollars: 12.5 });
      for (const call of calls) {
        expect(call.sql).toContain("$1");
        expect(call.params?.[0]).toBe("org-1");
      }
    },
  );
});

describe("create_order", () => {
  const validInput = {
    customerId: "cust-1",
    orderId: "ord-test-1",
    orderDate: "2026-12-12",
    items: [
      { productId: "prod-1", quantity: 2 },
      { productId: "prod-2", quantity: 1 },
    ],
  };

  it("copies catalog prices onto lines and inserts header + lines in the caller transaction", async () => {
    const { calls, client } = recordingClient(createOrderHandler);
    const result = await createOrder(client, "org-1", validInput);
    expect(result).toMatchObject({ orderId: "ord-test-1", status: "pending", totalDollars: 75 });
    expect(result.items[0]).toMatchObject({ sku: "SKU-TEST", unitPriceDollars: 25 });
    const itemInserts = calls.filter((c) => c.sql.includes("INSERT INTO order_items"));
    expect(itemInserts).toHaveLength(2);
    expect(itemInserts[0].params).toEqual(["org-1", "ord-test-1", "prod-1", 2, 2500]);
  });

  it("returns the same not-found error for a missing customer and saves nothing", async () => {
    const { calls, client } = recordingClient(createOrderHandler);
    await expect(
      createOrder(client, "org-1", { ...validInput, customerId: "cust-missing" }),
    ).rejects.toThrow(CreateOrderError);
    await expect(
      createOrder(client, "org-1", { ...validInput, customerId: "cust-missing" }),
    ).rejects.toThrow("Customer not found. Check the customer id and try again.");
    expect(calls.filter((c) => c.sql.startsWith("INSERT"))).toHaveLength(0);
  });

  it("refuses a missing product before inserting anything (no orphan header)", async () => {
    const { calls, client } = recordingClient(createOrderHandler);
    await expect(
      createOrder(client, "org-1", {
        ...validInput,
        items: [{ productId: "prod-missing", quantity: 1 }],
      }),
    ).rejects.toThrow("Product not found: prod-missing. Check the product id and try again.");
    expect(calls.filter((c) => c.sql.startsWith("INSERT"))).toHaveLength(0);
  });

  it("rejects duplicate product lines", async () => {
    const { client } = recordingClient(createOrderHandler);
    await expect(
      createOrder(client, "org-1", {
        ...validInput,
        items: [
          { productId: "prod-1", quantity: 1 },
          { productId: "prod-1", quantity: 2 },
        ],
      }),
    ).rejects.toThrow(/Duplicate product/);
  });
});

describe("tool inputs never accept a company id", () => {
  it("strict schemas reject orgId and unknown fields", () => {
    expect(listOrdersInputSchema.safeParse({ orgId: "org-b" }).success).toBe(false);
    expect(getSalesSummaryInputSchema.safeParse({ groupBy: "month", orgId: "org-b" }).success).toBe(false);
    expect(
      createOrderInputSchema.safeParse({
        customerId: "cust-1",
        orgId: "org-b",
        items: [{ productId: "prod-1", quantity: 1 }],
      }).success,
    ).toBe(false);
    expect(
      createOrderInputSchema.safeParse({
        customerId: "cust-1",
        items: [{ productId: "prod-1", quantity: 1, unitPriceCents: 1 }],
      }).success,
    ).toBe(false);
  });

  it("valid inputs receive documented defaults", () => {
    expect(listOrdersInputSchema.parse({}).limit).toBe(20);
    expect(getSalesSummaryInputSchema.parse({}).groupBy).toBe("month");
    expect(getSalesSummaryInputSchema.parse({}).limit).toBe(12);
  });
});

// The query check: catches planted bug 3 (a tool query with no org_id filter).
// The live data matrix cannot catch that bug because RLS still hides other
// companies' rows — so every query the tools emit is recorded here and must
// prove its tenant filter. describe_schema is exempt: it reads catalogs
// (information_schema / pg_constraint), never business rows.
describe("org_id query guard", () => {
  function assertOrgScoped(call: RecordedQuery) {
    const { sql, params } = call;
    if (/^\s*INSERT INTO (orders|order_items)\b/.test(sql)) {
      expect(sql).toMatch(/\(\s*org_id\s*,/);
      expect(params?.[0]).toBe("org-1");
      return;
    }
    expect(sql, `business query is missing its org_id filter:\n${sql}`).toMatch(/org_id\s*=\s*\$1/);
    expect(params?.[0]).toBe("org-1");
  }

  it("every business-table query in every Neon-backed tool is tenant-scoped", async () => {
    const all: RecordedQuery[] = [];

    for (const question of BUSINESS_QUESTIONS) {
      const { calls, client } = recordingClient();
      await answerBusinessQuestion(client, "org-1", question, 5);
      all.push(...calls);
    }
    {
      const { calls, client } = recordingClient(() => ({ rows: [{ exists: true }] }));
      await companyHasSalesData(client, "org-1");
      all.push(...calls);
    }
    for (const comparison of DESIGN_COMPARISONS) {
      const { calls, client } = recordingClient();
      await compareDesigns(client, "org-1", comparison);
      all.push(...calls);
    }
    {
      const { calls, client } = recordingClient(() => ({ rows: [] }));
      await listOrders(client, "org-1", {
        limit: 5,
        dateFrom: "2026-01-01",
        dateTo: "2026-12-31",
        customerId: "cust-1",
        productId: "prod-1",
        status: "shipped",
        cursor: encodeCursor("2026-06-01", "ord-1"),
      });
      all.push(...calls);
    }
    for (const groupBy of ["month", "product", "customer"] as const) {
      const { calls, client } = recordingClient((sql) =>
        sql.includes("GROUP BY")
          ? { rows: [] }
          : { rows: [{ order_count: 0, units_sold: 0, revenue_dollars: 0 }] },
      );
      await getSalesSummary(client, "org-1", { groupBy, limit: 5, dateFrom: "2026-01-01" });
      all.push(...calls);
    }
    {
      const { calls, client } = recordingClient(createOrderHandler);
      await createOrder(client, "org-1", {
        customerId: "cust-1",
        orderId: "ord-guard-1",
        orderDate: "2026-12-12",
        items: [{ productId: "prod-1", quantity: 1 }],
      });
      all.push(...calls);
    }

    expect(all.length).toBeGreaterThan(25);
    for (const call of all) assertOrgScoped(call);
  });
});
