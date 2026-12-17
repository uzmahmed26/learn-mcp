import { describe, expect, it } from "vitest";
import m001 from "../db/migrations/001_staging_flat_sales.sql?raw";
import m002 from "../db/migrations/002_normalize_1nf.sql?raw";
import m003 from "../db/migrations/003_normalize_2nf.sql?raw";
import m004 from "../db/migrations/004_normalize_3nf.sql?raw";
import { requireDatabaseUrl, withPgClient } from "./db";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  companyHasSalesData,
  compareDesigns,
  describeSalesSchema,
  DESIGN_COMPARISONS,
  QUESTION_QUERIES,
} from "./sales";

type RecordedQuery = { sql: string; params: unknown[] | undefined };

// A fake pg Client that records the SQL/params each tool sends, so the fixed
// queries can be checked without a live database (the live suite below
// covers actual row results when TEST_DATABASE_URL is configured).
function recordingClient(rows: Array<Record<string, unknown>> = [{ ok: true }]) {
  const calls: RecordedQuery[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows };
    },
  } as unknown as Parameters<typeof answerBusinessQuestion>[0];
  return { calls, client };
}

// Legacy Step 05 live suite applies migrations 001-004 (DDL), so it needs the
// owner role. Step 06's TEST_DATABASE_URL is the least-privilege connector
// (for RLS tests) and must not be given DDL work.
const livePgUrl = (() => {
  const url = process.env.TEST_OWNER_DATABASE_URL?.trim() || "";
  return url && !url.includes("ep-example") ? url : "";
})();

describe("Postgres client configuration", () => {
  it("throws a clear error when DATABASE_URL is missing", () => {
    expect(() => requireDatabaseUrl({})).toThrow(/DATABASE_URL/);
    expect(() => requireDatabaseUrl({ DATABASE_URL: "   " })).toThrow(/DATABASE_URL/);
  });
});

describe("SQL migrations and 3NF design invariants", () => {
  it("defines the staged flat table and 1NF -> 2NF -> 3NF migrations in order", () => {
    expect(m001).toContain("CREATE TABLE IF NOT EXISTS staging.flat_sales");
    expect(m001).toContain("SKU-101, SKU-104");
    expect(m001).toContain("Lahore");
    expect(m001).toContain("Karachi");

    expect(m002).toContain("CREATE TABLE IF NOT EXISTS sales_1nf_lines");
    expect(m002).toContain("LATERAL unnest");

    expect(m003).toContain("CREATE TABLE IF NOT EXISTS orders_2nf");
    expect(m003).toContain("CREATE TABLE IF NOT EXISTS products_2nf");
    expect(m003).toContain("CREATE TABLE IF NOT EXISTS order_items_2nf");

    expect(m004).toContain("CREATE TABLE IF NOT EXISTS customers");
    expect(m004).toContain("CREATE TABLE IF NOT EXISTS categories");
    expect(m004).toContain("CREATE TABLE IF NOT EXISTS products");
    expect(m004).toContain("CREATE TABLE IF NOT EXISTS orders");
    expect(m004).toContain("CREATE TABLE IF NOT EXISTS order_items");
  });

  it("enforces org_id in every 3NF primary key, composite foreign keys, and CHECK/UNIQUE constraints", () => {
    expect(m004).toContain("PRIMARY KEY (org_id, customer_id)");
    expect(m004).toContain("PRIMARY KEY (org_id, category_id)");
    expect(m004).toContain("PRIMARY KEY (org_id, product_id)");
    expect(m004).toContain("PRIMARY KEY (org_id, order_id)");
    expect(m004).toContain("PRIMARY KEY (org_id, order_id, product_id)");

    expect(m004).toContain("FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)");
    expect(m004).toContain("FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)");
    expect(m004).toContain("FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id)");
    expect(m004).toContain("FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)");

    expect(m004).toContain("UNIQUE (org_id, email)");
    expect(m004).toContain("UNIQUE (org_id, name)");
    expect(m004).toContain("UNIQUE (org_id, sku)");
    expect(m004).toContain("CHECK (catalog_price_cents > 0)");
    expect(m004).toContain("CHECK (quantity > 0)");
    expect(m004).toContain("CHECK (unit_price_cents > 0)");
    expect(m004).toContain("CHECK (status IN ('pending', 'confirmed', 'shipped', 'cancelled'))");
  });

  it("defines all ten named business questions with fixed queries", () => {
    expect(BUSINESS_QUESTIONS).toHaveLength(10);
    for (const q of BUSINESS_QUESTIONS) {
      expect(QUESTION_QUERIES[q]).toBeDefined();
      expect(typeof QUESTION_QUERIES[q].run).toBe("function");
    }
  });
});

describe("fixed SQL behind the read-only tools (recorded queries)", () => {
  it("revenue_by_category excludes cancelled order lines before aggregating", async () => {
    const { calls, client } = recordingClient();
    await answerBusinessQuestion(client, "org-1", "revenue_by_category", 5);

    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual(["org-1", 5]);
    // Regression: the cancelled filter must be inside the order_items
    // subquery joined to products. Filtering only a later LEFT JOIN orders
    // in the ON clause left cancelled lines in SUM(quantity)/revenue.
    expect(calls[0].sql).toMatch(
      /LEFT JOIN \(\s*SELECT oi2\.org_id, oi2\.order_id, oi2\.product_id, oi2\.quantity, oi2\.unit_price_cents\s+FROM order_items oi2\s+JOIN orders o2[\s\S]*WHERE oi2\.org_id = \$1 AND o2\.status <> 'cancelled'\s*\) oi/,
    );
    expect(calls[0].sql).not.toContain("LEFT JOIN orders o");
    expect(calls[0].sql).toContain("COUNT(DISTINCT oi.order_id)");
  });

  it("runs all ten business questions as org-scoped parameterized queries", async () => {
    for (const question of BUSINESS_QUESTIONS) {
      const { calls, client } = recordingClient();
      const result = await answerBusinessQuestion(client, "org-1", question, 7);
      expect(result.question).toBe(question);
      expect(result.rows).toEqual([{ ok: true }]);
      expect(calls).toHaveLength(1);
      expect(calls[0].sql).toContain("$1");
      expect(calls[0].params?.[0]).toBe("org-1");
      expect(calls[0].sql).not.toContain("org-1");
    }
  });

  it("runs all three design comparisons as two org-scoped queries each", async () => {
    for (const comparison of DESIGN_COMPARISONS) {
      const { calls, client } = recordingClient();
      const result = await compareDesigns(client, "org-1", comparison);
      expect(result.comparison).toBe(comparison);
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.sql).toContain("$1");
        expect(call.params).toEqual(["org-1"]);
      }
    }
  });
});

// Runs against a real Postgres database when TEST_OWNER_DATABASE_URL is configured.
describe.skipIf(!livePgUrl)("live Postgres integration (migrations, queries, tenant isolation)", () => {
  it("applies all migrations cleanly and runs schema, business, and comparison queries scoped by org_id", async () => {
    await withPgClient(livePgUrl, async (client) => {
      for (const sql of [m001, m002, m003, m004]) {
        await client.query(sql);
      }

      const schema = await describeSalesSchema(client, true);
      expect(schema.tables.map((t) => `${t.schema}.${t.name}`)).toEqual([
        "public.customers",
        "public.categories",
        "public.products",
        "public.orders",
        "public.order_items",
        "staging.flat_sales",
      ]);

      expect(await companyHasSalesData(client, "demo-org")).toBe(true);
      expect(await companyHasSalesData(client, "other-unseeded-org")).toBe(false);

      for (const question of BUSINESS_QUESTIONS) {
        const res = await answerBusinessQuestion(client, "demo-org", question, 10);
        expect(res.rows.length).toBeGreaterThan(0);

        const isolated = await answerBusinessQuestion(client, "other-unseeded-org", question, 10);
        if (question === "average_order_value") {
          expect(Number(isolated.rows[0]?.order_count ?? 0)).toBe(0);
        } else {
          expect(isolated.rows).toEqual([]);
        }
      }

      const citiesCmp = await compareDesigns(client, "demo-org", "customer_cities");
      const ayeshaFlat = citiesCmp.flatResult.find((r) => r.customer_id === "cust-001");
      expect(ayeshaFlat?.distinct_city_count).toBe(2);
      const ayeshaNorm = citiesCmp.normalizedResult.find((r) => r.customer_id === "cust-001");
      expect(ayeshaNorm?.city).toBe("Karachi");

      const prodCmp = await compareDesigns(client, "demo-org", "product_revenue");
      expect(prodCmp.flatResult.some((r) => String(r.raw_product_cell).includes(","))).toBe(true);

      const catCmp = await compareDesigns(client, "demo-org", "catalog_coverage");
      expect(catCmp.normalizedResult.some((r) => r.sku === "SKU-999" && r.order_line_count === 0)).toBe(true);
    });
  }, 30_000);
});
