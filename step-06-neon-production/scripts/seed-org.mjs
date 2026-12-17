import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadLocalDevVars } from "./migrate.mjs";

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseOrgId(argv) {
  const flagIndex = argv.indexOf("--org");
  if (flagIndex !== -1 && argv[flagIndex + 1]) {
    return argv[flagIndex + 1].trim();
  }
  return process.env.SEED_ORG_ID?.trim() ?? "";
}

export async function seedCompanyFromDemo(client, targetOrgId, sourceOrgId = "demo-org") {
  if (!targetOrgId) {
    throw new Error("Provide a target organization ID with --org <orgId> or SEED_ORG_ID.");
  }
  if (targetOrgId === sourceOrgId) {
    return { copied: false, reason: "Target org is already the demo org." };
  }

  // Step 06: FORCE row-level security applies to the owner too, so the seed
  // must set the tenant per transaction — first the source org to read its
  // rows, then (in a separate transaction) the target org to write copies.
  await client.query("BEGIN");
  let data;
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [sourceOrgId]);
    data = {
      flatSales: (await client.query(
        `SELECT row_id, order_id, order_date, order_status, customer_id, customer_name,
           customer_email, customer_city, product_codes, product_names, category_names,
           category_departments, catalog_prices_cents, unit_prices_cents, quantities
         FROM staging.flat_sales WHERE org_id = $1 ORDER BY row_id`,
        [sourceOrgId],
      )).rows,
      customers: (await client.query(
        "SELECT customer_id, name, email, city FROM customers WHERE org_id = $1 ORDER BY customer_id",
        [sourceOrgId],
      )).rows,
      categories: (await client.query(
        "SELECT category_id, name, department FROM categories WHERE org_id = $1 ORDER BY category_id",
        [sourceOrgId],
      )).rows,
      products: (await client.query(
        `SELECT product_id, category_id, sku, name, catalog_price_cents
         FROM products WHERE org_id = $1 ORDER BY product_id`,
        [sourceOrgId],
      )).rows,
      orders: (await client.query(
        "SELECT order_id, customer_id, order_date, status FROM orders WHERE org_id = $1 ORDER BY order_id",
        [sourceOrgId],
      )).rows,
      orderItems: (await client.query(
        `SELECT order_id, product_id, quantity, unit_price_cents
         FROM order_items WHERE org_id = $1 ORDER BY order_id, product_id`,
        [sourceOrgId],
      )).rows,
    };
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);

    for (const row of data.flatSales) {
      await client.query(
        `INSERT INTO staging.flat_sales (
           row_id, org_id, order_id, order_date, order_status,
           customer_id, customer_name, customer_email, customer_city,
           product_codes, product_names, category_names, category_departments,
           catalog_prices_cents, unit_prices_cents, quantities
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (org_id, row_id) DO NOTHING`,
        [
          row.row_id, targetOrgId, row.order_id, row.order_date, row.order_status,
          row.customer_id, row.customer_name, row.customer_email, row.customer_city,
          row.product_codes, row.product_names, row.category_names, row.category_departments,
          row.catalog_prices_cents, row.unit_prices_cents, row.quantities,
        ],
      );
    }
    for (const row of data.customers) {
      await client.query(
        `INSERT INTO customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, row.customer_id, row.name, row.email, row.city],
      );
    }
    for (const row of data.categories) {
      await client.query(
        `INSERT INTO categories (org_id, category_id, name, department)
         VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, row.category_id, row.name, row.department],
      );
    }
    for (const row of data.products) {
      await client.query(
        `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price_cents)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, product_id) DO NOTHING`,
        [targetOrgId, row.product_id, row.category_id, row.sku, row.name, row.catalog_price_cents],
      );
    }
    for (const row of data.orders) {
      await client.query(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, order_id) DO NOTHING`,
        [targetOrgId, row.order_id, row.customer_id, row.order_date, row.status],
      );
    }
    for (const row of data.orderItems) {
      await client.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
        [targetOrgId, row.order_id, row.product_id, row.quantity, row.unit_price_cents],
      );
    }

    await client.query("COMMIT");
    return { copied: true, targetOrgId };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadLocalDevVars();
  const connectionString = process.env.DATABASE_URL?.trim();
  const targetOrgId = parseOrgId(process.argv.slice(2));

  if (!connectionString) {
    console.error("Set DATABASE_URL in .dev.vars or the environment before seeding.");
    process.exit(1);
  }
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- --org <your-organization-id>");
    process.exit(1);
  }

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });

  try {
    await client.connect();
    const result = await seedCompanyFromDemo(client, targetOrgId);
    console.log(result.copied
      ? `Seeded sales data for company ${targetOrgId} from demo-org.`
      : result.reason);
  } finally {
    await client.end().catch(() => {});
  }
}
