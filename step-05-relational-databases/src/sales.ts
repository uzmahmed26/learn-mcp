import type { Client } from "pg";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_summary",
  "average_order_value",
  "products_without_orders",
  "price_history_differences",
  "recent_orders",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const DESIGN_COMPARISONS = [
  "customer_cities",
  "product_revenue",
  "catalog_coverage",
] as const;

export type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

export type SchemaColumn = {
  name: string;
  dataType: string;
  nullable: boolean;
};

export type SchemaForeignKey = {
  constraintName: string;
  columns: string[];
  referencesTable: string;
  referencesColumns: string[];
};

export type SchemaTable = {
  schema: string;
  name: string;
  columns: SchemaColumn[];
  primaryKey: string[];
  uniqueConstraints: string[][];
  foreignKeys: SchemaForeignKey[];
};

export type SchemaDescription = {
  tables: SchemaTable[];
  intentionalDenormalization: string;
};

const NORMALIZED_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
] as const;

export async function describeSalesSchema(
  client: Client,
  includeStaging: boolean,
): Promise<SchemaDescription> {
  const targets = includeStaging
    ? [
        { schema: "public", name: "customers" },
        { schema: "public", name: "categories" },
        { schema: "public", name: "products" },
        { schema: "public", name: "orders" },
        { schema: "public", name: "order_items" },
        { schema: "staging", name: "flat_sales" },
      ]
    : NORMALIZED_TABLES.map((name) => ({ schema: "public", name }));

  const targetSchemas = Array.from(new Set(targets.map((t) => t.schema)));
  const targetNames = targets.map((t) => t.name);

  const columnsResult = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: "YES" | "NO";
  }>(
    `SELECT table_schema, table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = ANY($1::text[])
       AND table_name = ANY($2::text[])
     ORDER BY table_schema, table_name, ordinal_position`,
    [targetSchemas, targetNames],
  );

  const constraintsResult = await client.query<{
    table_schema: string;
    table_name: string;
    constraint_name: string;
    constraint_type: "p" | "u" | "f";
    columns: string[];
    ref_schema: string | null;
    ref_table: string | null;
    ref_columns: string[] | null;
  }>(
    `SELECT
       n.nspname AS table_schema,
       c.relname AS table_name,
       con.conname AS constraint_name,
       con.contype AS constraint_type,
       ARRAY(
         SELECT a.attname::text
         FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
         ORDER BY k.ord
       ) AS columns,
       rn.nspname AS ref_schema,
       rc.relname AS ref_table,
       CASE
         WHEN con.confrelid = 0 THEN NULL
         ELSE ARRAY(
           SELECT ra.attname::text
           FROM unnest(con.confkey) WITH ORDINALITY AS fk(attnum, ord)
           JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = fk.attnum
           ORDER BY fk.ord
         )
       END AS ref_columns
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_class rc ON rc.oid = con.confrelid
     LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
     WHERE con.contype IN ('p', 'u', 'f')
       AND n.nspname = ANY($1::text[])
       AND c.relname = ANY($2::text[])
     ORDER BY n.nspname, c.relname, con.contype, con.conname`,
    [targetSchemas, targetNames],
  );

  const tableMap = new Map<string, SchemaTable>();
  for (const t of targets) {
    tableMap.set(`${t.schema}.${t.name}`, {
      schema: t.schema,
      name: t.name,
      columns: [],
      primaryKey: [],
      uniqueConstraints: [],
      foreignKeys: [],
    });
  }

  for (const col of columnsResult.rows) {
    const entry = tableMap.get(`${col.table_schema}.${col.table_name}`);
    if (!entry) continue;
    entry.columns.push({
      name: col.column_name,
      dataType: col.data_type,
      nullable: col.is_nullable === "YES",
    });
  }

  for (const con of constraintsResult.rows) {
    const entry = tableMap.get(`${con.table_schema}.${con.table_name}`);
    if (!entry) continue;
    if (con.constraint_type === "p") {
      entry.primaryKey = con.columns;
    } else if (con.constraint_type === "u") {
      entry.uniqueConstraints.push(con.columns);
    } else if (con.constraint_type === "f" && con.ref_table && con.ref_columns) {
      entry.foreignKeys.push({
        constraintName: con.constraint_name,
        columns: con.columns,
        referencesTable: con.ref_schema === "public"
          ? con.ref_table
          : `${con.ref_schema}.${con.ref_table}`,
        referencesColumns: con.ref_columns,
      });
    }
  }

  return {
    tables: Array.from(tableMap.values()).filter((t) => t.columns.length > 0),
    intentionalDenormalization:
      "order_items.unit_price_cents is kept intentionally alongside products.catalog_price_cents so historical invoices stay unchanged when catalog prices change.",
  };
}

type QuestionDefinition = {
  title: string;
  description: string;
  run: (client: Client, orgId: string, limit: number) => Promise<Array<Record<string, unknown>>>;
};

// Every query is fixed, parameterized with $1 = orgId from the verified token,
// and never accepts SQL from the model.
export const QUESTION_QUERIES: Record<BusinessQuestion, QuestionDefinition> = {
  monthly_revenue: {
    title: "Monthly revenue (excluding cancelled orders)",
    description: "Revenue and order count grouped by YYYY-MM.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS month,
           COUNT(DISTINCT o.order_id)::INT AS order_count,
           COALESCE(SUM(oi.quantity), 0)::INT AS units_sold,
           ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT AS revenue_dollars
         FROM orders o
         JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY DATE_TRUNC('month', o.order_date)
         ORDER BY month ASC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
  top_products: {
    title: "Top products by revenue (excluding cancelled orders)",
    description: "Products ranked by total line revenue.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           p.product_id,
           p.sku,
           p.name AS product_name,
           cat.name AS category_name,
           SUM(oi.quantity)::INT AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT AS revenue_dollars
         FROM order_items oi
         JOIN orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN categories cat
           ON cat.org_id = p.org_id AND cat.category_id = p.category_id
         WHERE oi.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY p.product_id, p.sku, p.name, cat.name
         ORDER BY revenue_dollars DESC, units_sold DESC, p.sku ASC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
  best_customers: {
    title: "Best customers by total spend (excluding cancelled orders)",
    description: "Customers ranked by total spend and order count.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           c.customer_id,
           c.name AS customer_name,
           c.city,
           COUNT(DISTINCT o.order_id)::INT AS order_count,
           ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT AS total_spend_dollars
         FROM customers c
         JOIN orders o
           ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE c.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY c.customer_id, c.name, c.city
         ORDER BY total_spend_dollars DESC, order_count DESC, c.customer_id ASC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
  revenue_by_category: {
    title: "Revenue by product category (excluding cancelled orders)",
    description: "Category and department revenue totals.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           cat.category_id,
           cat.name AS category_name,
           cat.department,
           COUNT(DISTINCT oi.order_id)::INT AS order_count,
           COALESCE(SUM(oi.quantity), 0)::INT AS units_sold,
           ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT AS revenue_dollars
         FROM categories cat
         LEFT JOIN products p
           ON p.org_id = cat.org_id AND p.category_id = cat.category_id
         LEFT JOIN (
           SELECT oi2.org_id, oi2.order_id, oi2.product_id, oi2.quantity, oi2.unit_price_cents
           FROM order_items oi2
           JOIN orders o2
             ON o2.org_id = oi2.org_id AND o2.order_id = oi2.order_id
           WHERE oi2.org_id = $1 AND o2.status <> 'cancelled'
         ) oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         WHERE cat.org_id = $1
         GROUP BY cat.category_id, cat.name, cat.department
         ORDER BY revenue_dollars DESC, cat.name ASC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
  revenue_by_city: {
    title: "Revenue by customer city (excluding cancelled orders)",
    description: "Revenue and distinct customers per city.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           c.city,
           COUNT(DISTINCT c.customer_id)::INT AS customer_count,
           COUNT(DISTINCT o.order_id)::INT AS order_count,
           ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT AS revenue_dollars
         FROM customers c
         JOIN orders o
           ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE c.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY c.city
         ORDER BY revenue_dollars DESC, c.city ASC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
  order_status_summary: {
    title: "Order summary by status",
    description: "Order count and value grouped by status.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           o.status,
           COUNT(DISTINCT o.order_id)::INT AS order_count,
           ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT AS total_dollars
         FROM orders o
         JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.status
         ORDER BY total_dollars DESC, o.status ASC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
  average_order_value: {
    title: "Order value statistics (excluding cancelled orders)",
    description: "Average, minimum, and maximum order totals.",
    run: async (client, orgId, _limit) => {
      const res = await client.query(
        `WITH order_totals AS (
           SELECT
             o.order_id,
             SUM(oi.quantity * oi.unit_price_cents) AS total_cents
           FROM orders o
           JOIN order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1 AND o.status <> 'cancelled'
           GROUP BY o.order_id
         )
         SELECT
           COUNT(*)::INT AS order_count,
           ROUND(AVG(total_cents) / 100.0, 2)::FLOAT AS avg_order_dollars,
           ROUND(MIN(total_cents) / 100.0, 2)::FLOAT AS min_order_dollars,
           ROUND(MAX(total_cents) / 100.0, 2)::FLOAT AS max_order_dollars,
           ROUND(SUM(total_cents) / 100.0, 2)::FLOAT AS total_revenue_dollars
         FROM order_totals`,
        [orgId],
      );
      return res.rows;
    },
  },
  products_without_orders: {
    title: "Catalog products with zero orders",
    description: "Products present in 3NF catalog even with no orders yet.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           p.product_id,
           p.sku,
           p.name AS product_name,
           cat.name AS category_name,
           ROUND(p.catalog_price_cents / 100.0, 2)::FLOAT AS catalog_price_dollars
         FROM products p
         JOIN categories cat
           ON cat.org_id = p.org_id AND cat.category_id = p.category_id
         LEFT JOIN order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         WHERE p.org_id = $1 AND oi.product_id IS NULL
         ORDER BY p.sku ASC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
  price_history_differences: {
    title: "Order lines where sale price differs from current catalog price",
    description: "Shows why order_items.unit_price_cents is copied on purpose.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           o.order_id,
           TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
           p.sku,
           p.name AS product_name,
           oi.quantity,
           ROUND(oi.unit_price_cents / 100.0, 2)::FLOAT AS historical_unit_price_dollars,
           ROUND(p.catalog_price_cents / 100.0, 2)::FLOAT AS current_catalog_price_dollars
         FROM order_items oi
         JOIN orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.unit_price_cents <> p.catalog_price_cents
         ORDER BY o.order_date ASC, o.order_id ASC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
  recent_orders: {
    title: "Recent orders",
    description: "Most recent orders with customer and total.",
    run: async (client, orgId, limit) => {
      const res = await client.query(
        `SELECT
           o.order_id,
           TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
           o.status,
           c.name AS customer_name,
           c.city,
           COUNT(oi.product_id)::INT AS line_count,
           ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT AS order_total_dollars
         FROM orders o
         JOIN customers c
           ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.order_id, o.order_date, o.status, c.name, c.city
         ORDER BY o.order_date DESC, o.order_id DESC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows;
    },
  },
};

export async function companyHasSalesData(client: Client, orgId: string): Promise<boolean> {
  const res = await client.query<{ exists: boolean }>(
    "SELECT EXISTS(SELECT 1 FROM customers WHERE org_id = $1) AS exists",
    [orgId],
  );
  return Boolean(res.rows[0]?.exists);
}

export async function answerBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestion,
  limit: number,
) {
  const def = QUESTION_QUERIES[question];
  const rows = await def.run(client, orgId, limit);
  return {
    question,
    title: def.title,
    rows,
  };
}

export async function compareDesigns(
  client: Client,
  orgId: string,
  comparison: DesignComparison,
) {
  if (comparison === "customer_cities") {
    const flatRes = await client.query(
      `SELECT
         customer_id,
         customer_name,
         ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_seen,
         COUNT(DISTINCT customer_city)::INT AS distinct_city_count
       FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY customer_id, customer_name
       ORDER BY distinct_city_count DESC, customer_id ASC`,
      [orgId],
    );
    const normRes = await client.query(
      `SELECT customer_id, name AS customer_name, city
       FROM customers
       WHERE org_id = $1
       ORDER BY customer_id ASC`,
      [orgId],
    );
    return {
      comparison,
      anomalyType: "Update anomaly (3NF violation)",
      explanation:
        "In staging.flat_sales, customer_city is repeated on every order line, so updating only newer rows left Ayesha Traders (cust-001) with two cities ('Karachi' and 'Lahore'). Moving customer facts to customers stores one canonical city per customer.",
      flatResult: flatRes.rows,
      normalizedResult: normRes.rows,
    };
  }

  if (comparison === "product_revenue") {
    const flatRes = await client.query(
      `SELECT
         product_codes AS raw_product_cell,
         ARRAY_AGG(DISTINCT product_names ORDER BY product_names) AS raw_names,
         COUNT(*)::INT AS flat_row_count,
         ROUND(SUM(
           CASE
             WHEN unit_prices_cents ~ '^\\d+$' AND quantities ~ '^\\d+$'
               THEN unit_prices_cents::BIGINT * quantities::BIGINT
             ELSE 0
           END
         ) / 100.0, 2)::FLOAT AS parsed_single_item_revenue_dollars
       FROM staging.flat_sales
       WHERE org_id = $1 AND order_status <> 'cancelled'
       GROUP BY product_codes
       ORDER BY parsed_single_item_revenue_dollars DESC, product_codes ASC`,
      [orgId],
    );
    const normRes = await client.query(
      `SELECT
         p.sku,
         p.name AS product_name,
         SUM(oi.quantity)::INT AS units_sold,
         ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT AS revenue_dollars
       FROM order_items oi
       JOIN orders o
         ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       JOIN products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1 AND o.status <> 'cancelled'
       GROUP BY p.sku, p.name
       ORDER BY revenue_dollars DESC, p.sku ASC`,
      [orgId],
    );
    return {
      comparison,
      anomalyType: "1NF violation (multi-value cells) & 2NF update anomaly (product name drift)",
      explanation:
        "staging.flat_sales puts multiple SKUs in one cell (for example 'SKU-101, SKU-104') so plain grouping cannot sum those sales into individual products, and SKU-101 appears with both 'Thermal Printer' and 'Thermal Label Printer'. Normalizing to 1NF/2NF/3NF splits each line item and stores one canonical product name in products.",
      flatResult: flatRes.rows,
      normalizedResult: normRes.rows,
    };
  }

  const flatRes = await client.query(
    `SELECT
       COUNT(DISTINCT product_codes)::INT AS distinct_product_cells,
       ARRAY_AGG(DISTINCT category_names ORDER BY category_names) AS categories_present
     FROM staging.flat_sales
     WHERE org_id = $1`,
    [orgId],
  );
  const normRes = await client.query(
    `SELECT
       p.sku,
       p.name AS product_name,
       cat.name AS category_name,
       COUNT(oi.order_id)::INT AS order_line_count
     FROM products p
     JOIN categories cat
       ON cat.org_id = p.org_id AND cat.category_id = p.category_id
     LEFT JOIN order_items oi
       ON oi.org_id = p.org_id AND oi.product_id = p.product_id
     WHERE p.org_id = $1
     GROUP BY p.sku, p.name, cat.name
     ORDER BY order_line_count ASC, p.sku ASC`,
    [orgId],
  );
  return {
    comparison,
    anomalyType: "Insert & delete anomalies (2NF/3NF violation)",
    explanation:
      "staging.flat_sales cannot represent a product or category until an order exists for it, and deleting an order wipes out that product or category. In 3NF, Steel-Toe Safety Boots (SKU-999) in Safety Gear exists cleanly in products and categories with 0 orders.",
    flatResult: flatRes.rows,
    normalizedResult: normRes.rows,
  };
}
