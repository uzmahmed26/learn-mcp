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

  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO staging.flat_sales (
         row_id, org_id, order_id, order_date, order_status,
         customer_id, customer_name, customer_email, customer_city,
         product_codes, product_names, category_names, category_departments,
         catalog_prices_cents, unit_prices_cents, quantities
       )
       SELECT
         row_id, $1, order_id, order_date, order_status,
         customer_id, customer_name, customer_email, customer_city,
         product_codes, product_names, category_names, category_departments,
         catalog_prices_cents, unit_prices_cents, quantities
       FROM staging.flat_sales
       WHERE org_id = $2
       ON CONFLICT (org_id, row_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO categories (org_id, category_id, name, department)
       SELECT $1, category_id, name, department
       FROM categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price_cents)
       SELECT $1, product_id, category_id, sku, name, catalog_price_cents
       FROM products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price_cents)
       SELECT $1, order_id, product_id, quantity, unit_price_cents
       FROM order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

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
